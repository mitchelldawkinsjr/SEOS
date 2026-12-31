import { improvementMarker,isDirectedPR } from "./directed-improvement.mjs";
import { approvedMergeHead, mergePrNumber } from "./merge-guard.mjs";
/**
 * GitHub Project board projection: moves each workstream's child issue (and the
 * epic hub issue) across Status swimlanes Todo → In Progress → Review → Done.
 *
 * Level-triggered: every interval it derives the lane from current SEOS state +
 * PR state and writes only cards whose lane changed, so a missed webhook or a
 * restart self-heals. PR reconciliation also runs without a Projects board to
 * recover the workstream state when a repo webhook is missing.
 */

const IN_PROGRESS = new Set([
  "leased",
  "running",
  "waiting_message",
  "waiting_quota",
  "waiting_human",
  "validating",
  "changes_requested",
  "recovery_required",
]);
const FINISHED = new Set(["review", "awaiting_merge", "completed"]);

/** Swimlane for a workstream. `pr` = { state, merged } of ws.prRef, if known. */
export function boardStatus(ws, pr = null) {
  const s = ws.state;
  if (s === "merged" || s === "cancelled" || pr?.merged) return "Done";
  if (IN_PROGRESS.has(s)) return "In Progress";
  if (FINISHED.has(s)) {
    if (ws.prRef) return pr?.state === "closed" ? "Todo" : "Review"; // closed unmerged = rejected
    // No PR: reviewers/researchers/no-change runs have nothing to merge.
    return s === "completed" ? "Done" : "Review";
  }
  return "Todo"; // planned, awaiting_approval, blocked_dependency, ready, queued, failed
}

/** Epic hub card follows its children. */
export function epicBoardStatus(statuses) {
  if (!statuses.length || statuses.every((s) => s === "Todo")) return "Todo";
  if (statuses.every((s) => s === "Done")) return "Done";
  if (statuses.some((s) => s === "In Progress")) return "In Progress";
  if (statuses.every((s) => s === "Done" || s === "Review")) return "Review";
  return "In Progress";
}

export function createBoardSync({
  store,
  github,
  intervalMs = Number(process.env.SEOS_V2_BOARD_SYNC_MS || 60_000),
  enabled = Boolean(github?.projectConfigured) &&
    typeof github?.setIssueStatus === "function" &&
    process.env.SEOS_V2_BOARD_SYNC !== "0",
  log = console,
  onMerged = null, // async (markMerged result) => void — e.g. milestone roll-forward
} = {}) {
  const reconciliationEnabled = typeof github?.getPullRequestState === "function";
  const lanes = new Map(); // githubIssueRef -> last lane written
  const prs = new Map(); // prRef -> closed PR state (final, never re-fetched)
  const searched = new Map(); // workstreamId -> last marker search with no hit (ms)
  const SEARCH_RETRY_MS = 10 * 60_000;

  /** Bind a PR opened outside the worker (found by its seos:workstream marker). */
  async function discoverPr(ws, repo, errors) {
    if (typeof github.findWorkstreamPullRequest !== "function") return;
    if (Date.now() - (searched.get(ws.id) || 0) < SEARCH_RETRY_MS) return;
    const r = await github.findWorkstreamPullRequest({ repo, workstreamId: ws.id });
    if (!r?.ok) {
      errors.push({ ref: ws.key, label: ws.key, code: r?.code || "pr_search_failed", message: r?.message || null });
      return;
    }
    if (!r.pr?.url || improvementMarker(r.pr.body,r.pr.head) || isDirectedPR(store,r.pr.url,r.pr.head,repo)) {
      searched.set(ws.id, Date.now());
      return;
    }
    store.bindWorkstreamGithub(ws.id, { prRef: r.pr.url, branch: r.pr.head || null });
    ws.prRef = r.pr.url;
    ws.branch = r.pr.head || ws.branch;
  }
  /** Approved PR went stale (sibling merges): reuse the fixup loop, then re-review. */
  function sendBackForMerge(ws, errors) {
    try {
      const plan = store.getApprovedPlan?.(ws.epicId)?.plan;
      const reviewerKey = (plan?.workstreams || []).find((p) => p.reviewsKey === ws.key)?.key;
      const reviewer = reviewerKey
        ? store.listWorkstreams({ epicId: ws.epicId }).find((w) => w.key === reviewerKey)
        : null;
      store.applyReviewVerdict({
        reviewerWorkstreamId: reviewer?.id || null,
        targetWorkstreamId: ws.id,
        verdict: "request_changes",
        kind: "conflict",
        summary: "The PR now conflicts with the base branch after sibling PRs merged.",
        findings: [
          {
            id: "F-001",
            severity: "blocker",
            issue: "merge conflict with base",
            fix: "merge origin/main into this branch, keep both sides' additions, run the checks, commit and push (no force-push)",
          },
        ],
        prRef: ws.prRef,
      });
    } catch (err) {
      errors.push({ ref: ws.prRef, label: ws.key, code: "conflict_requeue_failed", message: err.message });
    }
  }
  /**
   * Keep the workstream's own issue pointing at its PR: a comment + description
   * line once the PR is approved (ready to merge), the line flipped once merged.
   */
  async function publishPrStatus(ws, pr, errors) {
    if (!ws.githubIssueRef || !ws.prRef || String(ws.role || "").toLowerCase() === "reviewer") return;
    if (typeof store.hasIssueNotice !== "function") return;
    const merged = ws.state === "merged" || pr?.merged;
    const status = merged ? "merged" : ws.state === "awaiting_merge" ? "ready" : null;
    if (!status) return;
    const key = `${status}:${ws.prRef}`;
    if (store.hasIssueNotice(ws.id, key)) return;
    // Only flip a line we wrote: never retro-edit issues finished before this feature.
    if (status === "merged" && !store.hasIssueNotice(ws.id, `ready:${ws.prRef}`)) return;
    const prNum = ws.prRef.split("/").pop();
    if (status === "ready") {
      const v = store.latestReviewVerdict?.(ws.id);
      const reviewer = v?.reviewerWorkstreamId ? store.getWorkstream(v.reviewerWorkstreamId)?.key : null;
      const body = [
        `✅ **[${ws.key}] approved — ready to merge**`,
        "",
        `Pull request: ${ws.prRef}`,
        v?.reviewSummary
          ? `Review${reviewer ? ` by [${reviewer}]` : ""}${v.headSha ? ` at \`${String(v.headSha).slice(0, 7)}\`` : ""}: ${String(v.reviewSummary).slice(0, 1200)}`
          : null,
        "",
        `<!-- seos:event:ready_${ws.id}_${prNum} -->`,
      ]
        .filter((l) => l !== null)
        .join("\n");
      const c = await github.publishEpicComment({
        epicRef: ws.githubIssueRef,
        githubIssueRef: ws.githubIssueRef,
        body,
        dedupeKey: `ready:${ws.id}:${ws.prRef}`,
      });
      if (!c?.ok) {
        errors.push({ ref: ws.githubIssueRef, label: ws.key, code: c?.code || "comment_failed", message: c?.message || null });
        return;
      }
    }
    if (typeof github.getIssue === "function" && typeof github.updateIssueBody === "function") {
      const issue = await github.getIssue({ githubIssueRef: ws.githubIssueRef });
      if (issue?.ok) {
        const line =
          status === "merged"
            ? `**Pull request:** ${ws.prRef} — merged`
            : `**Pull request:** ${ws.prRef} — approved, ready to merge`;
        const block = `<!-- seos:pr -->\n${line}\n<!-- /seos:pr -->`;
        const current = issue.body || "";
        const next = /<!-- seos:pr -->[\s\S]*?<!-- \/seos:pr -->/.test(current)
          ? current.replace(/<!-- seos:pr -->[\s\S]*?<!-- \/seos:pr -->/, block)
          : `${block}\n\n${current}`;
        if (next !== current) await github.updateIssueBody({ githubIssueRef: ws.githubIssueRef, body: next });
      }
    }
    store.recordIssueNotice(ws.id, key, `${ws.key} issue updated: PR #${prNum} ${status}`);
  }

  let startupTimer = null;
  let timer = null;
  let inFlight = false;
  let last = { at: null, ok: null, moved: [], errors: [] };

  async function prState(prRef) {
    if (prs.has(prRef)) return prs.get(prRef);
    // shortcut: one REST call per open PR per interval; batch via GraphQL if PR count grows past ~100
    const r = await github.getPullRequestState(prRef);
    if (!r?.ok) return null;
    if (r.state === "closed" && r.merged) prs.set(prRef, r);
    return r;
  }

  async function runOnce() {
    if (!enabled && !reconciliationEnabled) return { skipped: true, reason: "disabled" };
    if (inFlight) return { skipped: true, reason: "in_flight" };
    inFlight = true;
    const moved = [];
    const errors = [];
    async function move(ref, lane, label) {
      if (lanes.get(ref) === lane) return;
      const r = await github.setIssueStatus({ githubIssueRef: ref, status: lane });
      if (r?.ok) {
        lanes.set(ref, lane);
        moved.push({ ref, lane, label });
      } else {
        errors.push({ ref, label, code: r?.code || "error", message: r?.message || null });
      }
    }
    try {
      const byEpic = new Map();
      const epics = store.listEpics();
      const repoOf = new Map(epics.map((e) => [e.id, e.repo]));
      for (const ws of store.listWorkstreams()) {
        let pr = null;
        const implementer = ["implementer", "verification-author"].includes(String(ws.role || "").toLowerCase());
        if (reconciliationEnabled && implementer && !ws.prRef && FINISHED.has(ws.state) && repoOf.get(ws.epicId)) {
          await discoverPr(ws, repoOf.get(ws.epicId), errors);
        }
        if (reconciliationEnabled && ws.prRef && !["merged", "cancelled"].includes(ws.state)) {
          pr = await prState(ws.prRef);
          if (enabled && ws.state === "awaiting_merge" && pr?.state === "open" && pr.mergeable === false) {
            sendBackForMerge(ws, errors);
            ws.state = store.getWorkstream(ws.id)?.state || ws.state;
          }
          // Owner auto-merge: squash open review-ok PRs when the plane flag is on.
          if (
            enabled &&
            ws.state === "awaiting_merge" &&
            pr?.state === "open" &&
            pr.mergeable !== false &&
            typeof store.getAutoMerge === "function" &&
            store.getAutoMerge() &&
            typeof github.mergePullRequest === "function"
          ) {
            const repo = repoOf.get(ws.epicId);
            const num = mergePrNumber(ws.prRef, repo);
            const approval = approvedMergeHead(store, ws, pr);
            if (repo && num && approval.ok) {
              try {
                const merged = await github.mergePullRequest({
                  expectedHeadSha: approval.sha,
                  repoFullName: repo,
                  number: num,
                  method: "squash",
                  commitTitle: `${ws.key}: ${ws.title || "SEOS auto-merge"}`,
                });
                if (merged?.ok && merged.merged === true && typeof store.markMerged === "function") {
                  const marked = store.markMerged(ws.id, { actor: "owner-auto-merge" });
                  if (onMerged && marked?.milestoneComplete?.complete) await onMerged(marked);
                  pr = await prState(ws.prRef);
                  ws.state = store.getWorkstream(ws.id)?.state || ws.state;
                } else if (!merged?.ok || merged.merged !== true) {
                  errors.push({
                    ref: ws.prRef,
                    label: ws.key,
                    code: merged?.code || "auto_merge_failed",
                    message: merged?.message || null,
                  });
                }
              } catch (err) {
                errors.push({
                  ref: ws.prRef,
                  label: ws.key,
                  code: "auto_merge_exception",
                  message: err.message,
                });
              }
            }
          }
          if (pr?.merged && ws.state !== "merged" && typeof store.markMerged === "function") {
            try {
              const merged = store.markMerged(ws.id, { actor: "github-reconcile" });
              ws.state = store.getWorkstream(ws.id)?.state || ws.state;
              if (onMerged && merged?.milestoneComplete?.complete) await onMerged(merged);
            } catch (err) {
              errors.push({ ref: ws.prRef, label: ws.key, code: "mark_merged_failed", message: err.message });
            }
          }
        }
        if (enabled) {
          try {
            await publishPrStatus(ws, pr, errors);
          } catch (err) {
            errors.push({ ref: ws.githubIssueRef, label: ws.key, code: "pr_status_failed", message: err.message });
          }
          const lane = boardStatus(ws, pr);
          if (!byEpic.has(ws.epicId)) byEpic.set(ws.epicId, []);
          byEpic.get(ws.epicId).push(lane);
          if (ws.githubIssueRef) await move(ws.githubIssueRef, lane, ws.key);
        }
      }
      for (const epic of epics) {
        if (epic.githubIssueRef && byEpic.has(epic.id)) {
          await move(epic.githubIssueRef, epicBoardStatus(byEpic.get(epic.id)), "epic");
        }
      }
      last = { at: new Date().toISOString(), ok: errors.length === 0, moved, errors };
      if (moved.length) log.log(`[board-sync] moved ${moved.map((m) => `${m.label}→${m.lane}`).join(", ")}`);
      if (errors.length) log.error?.(`[board-sync] ${errors.length} error(s): ${errors[0].code} ${errors[0].message || ""}`);
      return last;
    } catch (err) {
      last = { at: new Date().toISOString(), ok: false, moved, errors: [...errors, { code: "sync_failed", message: err.message }] };
      log.error?.(`[board-sync] failed: ${err.message}`);
      return last;
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if ((!enabled && !reconciliationEnabled) || timer) return status();
    const ms = Math.max(10_000, Number(intervalMs) || 60_000);
    log.log(`[board-sync] enabled interval=${ms}ms`);
    startupTimer = setTimeout(() => void runOnce(), 3_000);
    startupTimer.unref?.();
    timer = setInterval(() => void runOnce(), ms);
    if (typeof timer.unref === "function") timer.unref();
    return status();
  }

  function stop() {
    if (startupTimer) clearTimeout(startupTimer);
    if (timer) clearInterval(timer);
    startupTimer = null;
    timer = null;
    return status();
  }

  function status() {
    return { enabled, reconciliationEnabled, running: Boolean(timer), intervalMs, last };
  }

  return { start, stop, status, runOnce };
}
