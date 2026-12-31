import { approvedMergeHead, mergePrNumber } from "./merge-guard.mjs";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createGithubAdapter,
  createGithubOutboxPublisher,
} from "@seos/github-adapter";
import { createAutoScheduler } from "./auto-scheduler.mjs";
import { createBoardSync } from "./board-sync.mjs";
import { createNotifier } from "./notify.mjs";
import { createPlaneIntegration } from "./plane-sync.mjs";
import { provisionHubAfterApprove } from "./github-hub.mjs";
import { editMilestoneText, listMilestoneIds, milestonesDigest, milestoneStatus, needsPlanSeed, seedPlanFromEpic } from "./seed-plan.mjs";
import { installPauseSupport } from "../ws1-pause/store.mjs";
import { installWaitingSupport } from "../ws1-server/index.mjs";
import { installScopeCardSupport } from "../ws2-scope/index.mjs";
import { assertEpicOpen, createV2Store, isCloudWorkerId } from "./store.mjs";
import { cleanChanges, launchChangesView } from "./launch-changes.mjs";
import { backupV2Db } from "./db.mjs";
import { claimLimitMs, rosterBoard, workerBoard } from "./worker-board.mjs";

// Default: a finished milestone only PROPOSES the next plan; a human reviews
// scopes/dependencies and approves it in the console. Opt in to auto-run with =1.
// Read live: the owner can change it in Settings without a restart.
const milestoneAutoApprove = () => process.env.SEOS_V2_MILESTONE_AUTO_APPROVE === "1";

const SPEC_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../docs/specs/seos-v2"
);

export function createV2Router({ dataDir, enabled = true, github } = {}) {
  if (!enabled) {
    return {
      enabled: false,
      async handle() {
        return null;
      },
      store: null,
      verifyGithubWebhook() {
        return false;
      },
    };
  }

  const dbPath = process.env.SEOS_V2_DB || join(dataDir, "seos-v2.sqlite");
  const store = installScopeCardSupport(
    installWaitingSupport(installPauseSupport(createV2Store(dbPath)))
  );
  store.applySettingOverrides?.(process.env);
  const githubAdapter = github || createGithubAdapter();
  const publishOutbox = createGithubOutboxPublisher(githubAdapter);
  const autoScheduler = createAutoScheduler({ store });
  const boardSync = createBoardSync({
    store,
    github: githubAdapter,
    // Merges found by polling (no webhook) must advance milestones too.
    onMerged: (result) => maybeRollForwardMilestone(store, githubAdapter, result),
  });

  const notifier = createNotifier({ store, boardSync });
  const planeSync = createPlaneIntegration({ store });

  // Daily DB snapshot into the data volume. shortcut: same disk as the live DB;
  // copy SEOS_V2_BACKUP_DIR off the VPS for disaster recovery.
  const backupDir = process.env.SEOS_V2_BACKUP_DIR || join(dataDir, "backups");
  const backups = {
    timer: null,
    last: null,
    async runOnce() {
      try {
        this.last = { at: new Date().toISOString(), ok: true, file: await backupV2Db(store.db, backupDir) };
      } catch (err) {
        this.last = { at: new Date().toISOString(), ok: false, error: err.message };
        console.error(`[backup] ${err.message}`);
      }
      return this.last;
    },
    start() {
      if (this.timer || process.env.SEOS_V2_BACKUP === "0") return;
      setTimeout(() => void this.runOnce(), 60_000).unref?.();
      this.timer = setInterval(() => void this.runOnce(), 24 * 3600_000);
      this.timer.unref?.();
    },
  };

  async function handle(req, res, { pathname, send, readBody, rawBody, principal } = {}) {
    try {
      if (pathname.startsWith("/v1/integrations/plane")) {
        return await planeSync.handle(req, res, { pathname, send, readBody });
      }
      if (req.method === "GET" && pathname === "/v1/capabilities") {
        return send(res, 200, store.getCapabilities());
      }

      if (req.method === "GET" && pathname === "/v1/settings") {
        return send(res, 200, store.getSettings());
      }
      const settingMatch = pathname.match(/^\/v1\/settings\/([A-Za-z]+)$/);
      if (req.method === "POST" && settingMatch) {
        // One owner-changeable setting (see EDITABLE_SETTINGS in the store). value: null resets it.
        const body = await readBody(req);
        if (!("value" in body)) return send(res, 400, { error: "value required (null resets it)" });
        return send(res, 200, store.setSetting(settingMatch[1], body.value, { actor: body.actor || "owner" }));
      }
      if (req.method === "GET" && pathname === "/v1/settings/model-matrix") {
        return send(res, 200, store.getModelMatrix());
      }
      if (req.method === "POST" && pathname === "/v1/settings/model-matrix") {
        const body = await readBody(req);
        return send(res, 200, store.setModelMatrix(body));
      }

      if (req.method === "POST" && pathname === "/v1/settings/auto-scope") {
        const body = await readBody(req);
        const enabled = body.enabled ?? body.autoScope;
        if (typeof enabled !== "boolean") {
          return send(res, 400, { error: "enabled boolean required" });
        }
        const result = store.setAutoScope(enabled, { actor: body.actor || "owner" });
        return send(res, 200, { ...result, approved: enabled ? store.sweepAutoScope() : [] });
      }

      if (req.method === "POST" && pathname === "/v1/settings/auto-merge") {
        const body = await readBody(req);
        const enabled = body.enabled ?? body.autoMerge;
        if (typeof enabled !== "boolean") {
          return send(res, 400, { error: "enabled boolean required" });
        }
        const result = store.setAutoMerge(enabled, { actor: body.actor || "owner" });
        let swept = [];
        if (enabled) {
          const waiting = store
            .listWorkstreams()
            .filter(
              (w) =>
                (w.state === "awaiting_merge" || w.status === "awaiting_merge") &&
                String(w.role || "").toLowerCase() === "implementer" &&
                w.prRef
            );
          for (const w of waiting) {
            swept.push(await maybeAutoMerge(store, githubAdapter, w.id));
          }
        }
        return send(res, 200, { ...result, swept });
      }
      const summaryPath = String(pathname || "").replace(/\/+$/, "") || "/";
      if (
        req.method === "GET" &&
        (summaryPath === "/v1/epics-summary" || summaryPath === "/v1/portfolio")
      ) {
        return send(res, 200, store.getPortfolio());
      }
      if (req.method === "GET" && pathname === "/v1/epics") {
        return send(res, 200, { epics: store.listEpics() });
      }
      if (req.method === "POST" && pathname === "/v1/epics") {
        const body = await readBody(req);
        if (!body.title || !body.objective) {
          return send(res, 400, { error: "title and objective required" });
        }
        const epic = store.createEpic(body);
        // Optional Projects projection — never blocks epic create.
        let projectSync = null;
        if (
          epic.githubIssueRef &&
          githubAdapter.projectConfigured &&
          typeof githubAdapter.syncEpicToProject === "function" &&
          body.syncProject !== false
        ) {
          try {
            projectSync = await githubAdapter.syncEpicToProject({
              epicId: epic.id,
              githubIssueRef: epic.githubIssueRef,
              gate: body.projectGate || "Draft",
              approval: body.projectApproval || "none",
            });
          } catch (err) {
            projectSync = { ok: false, message: String(err?.message || err) };
          }
        }
        return send(res, 201, { epic, projectSync });
      }

      const epicMatch = pathname.match(/^\/v1\/epics\/([^/]+)$/);
      if (req.method === "GET" && epicMatch) {
        const epic = store.getEpic(decodeURIComponent(epicMatch[1]));
        if (!epic) return send(res, 404, { error: "not found" });
        return send(res, 200, { epic });
      }

      // Mark an epic completed (a draft is closed instead), or undo it. dryRun lists what completing would cancel and what isn't done.
      const completeMatch = pathname.match(/^\/v1\/epics\/([^/]+)\/complete$/);
      if (req.method === "POST" && completeMatch) {
        const epicId = decodeURIComponent(completeMatch[1]);
        const body = await readBody(req);
        if (body.dryRun) return send(res, 200, { dryRun: true, ...store.epicCompletionPreview(epicId) });
        return send(res, 200, store.completeEpic(epicId, body));
      }
      const reopenMatch = pathname.match(/^\/v1\/epics\/([^/]+)\/reopen$/);
      if (req.method === "POST" && reopenMatch) {
        return send(res, 200, store.reopenEpic(decodeURIComponent(reopenMatch[1]), await readBody(req)));
      }

      const timelineMatch = pathname.match(/^\/v1\/epics\/([^/]+)\/timeline$/);
      if (req.method === "GET" && timelineMatch) {
        return send(res, 200, {
          events: store.getTimeline(decodeURIComponent(timelineMatch[1])),
        });
      }

      const refreshMatch = pathname.match(/^\/v1\/epics\/([^/]+)\/refresh$/);
      if (req.method === "POST" && refreshMatch) {
        const epicId = decodeURIComponent(refreshMatch[1]);
        const epic = store.getEpic(epicId);
        if (!epic) return send(res, 404, { error: "epic not found" });
        if (!epic.githubIssueRef) return send(res, 409, { error: "epic has no linked GitHub issue" });
        if (typeof githubAdapter.getIssue !== "function") {
          return send(res, 501, { error: "GitHub adapter cannot read issues" });
        }
        const issue = await githubAdapter.getIssue({ githubIssueRef: epic.githubIssueRef });
        if (!issue?.ok) return send(res, 502, { error: issue?.message || issue?.code || "issue read failed" });
        const r = store.refreshEpicFromIssue(epicId, { title: issue.title, objective: issue.body, actor: "owner" });
        return send(res, 200, { changed: r.changed, ...milestoneStatus(r.epic, store.listWorkstreams({ epicId }), store.provenCriteria(epicId)) });
      }

      const msMatch = pathname.match(/^\/v1\/epics\/([^/]+)\/milestones$/);
      if (req.method === "GET" && msMatch) {
        const epicId = decodeURIComponent(msMatch[1]);
        const epic = store.getEpic(epicId);
        if (!epic) return send(res, 404, { error: "epic not found" });
        return send(res, 200, {
          epicId,
          autoApprove: milestoneAutoApprove(),
          digest: milestonesDigest(epic.objective || ""),
          nextPicked: store.getNextMilestone(epicId),
          ...milestoneStatus(epic, store.listWorkstreams({ epicId }), store.provenCriteria(epicId)),
        });
      }

      // Change milestones: add, rename, reorder, rewrite a checklist, or pick the next one to plan.
      // Owner, or a steward in the owner's name with Agent approvals on (plan item 9, option A).
      // With dryRun the reply is the before/after preview and nothing is saved.
      if (req.method === "POST" && msMatch) {
        const epicId = decodeURIComponent(msMatch[1]);
        const body = await readBody(req);
        const input = {
          changes: body.changes || [],
          next: body.next,
          expectedDigest: body.expectedDigest || null,
          actor: body.actor || "owner",
          onBehalfOf: body.onBehalfOf || null,
        };
        const checked = store.planMilestoneEdit(epicId, input);
        const preview = { epicId, digest: checked.digest, before: checked.before, after: checked.after, added: checked.added, next: checked.next, recordedBy: checked.recordedBy };
        if (body.dryRun) return send(res, 200, { dryRun: true, ...preview });

        // The GitHub issue is where milestones live; write the change there first so the
        // next refresh from the issue keeps it.
        let objective = checked.objective;
        let issueUpdated = false;
        const epic = store.getEpic(epicId);
        const canWriteIssue =
          epic.githubIssueRef && typeof githubAdapter.getIssue === "function" && typeof githubAdapter.updateIssueBody === "function";
        if (checked.changed && canWriteIssue) {
          const issue = await githubAdapter.getIssue({ githubIssueRef: epic.githubIssueRef });
          if (!issue?.ok) return send(res, 502, { error: issue?.message || "couldn't read the GitHub issue" });
          if (milestonesDigest(issue.body || "") !== checked.digest) {
            return send(res, 409, { error: "The GitHub issue's milestones differ from SEOS's copy. Refresh the epic, then try again.", code: "E_STALE" });
          }
          objective = editMilestoneText(issue.body || "", input.changes).objective;
          const wrote = await githubAdapter.updateIssueBody({ githubIssueRef: epic.githubIssueRef, body: objective });
          if (wrote && wrote.ok === false) return send(res, 502, { error: wrote.message || "couldn't update the GitHub issue" });
          issueUpdated = true;
        }
        store.saveMilestoneEdit(epicId, {
          objective,
          next: checked.next,
          recordedBy: checked.recordedBy,
          reason: body.reason || null,
          changes: input.changes,
        });
        const fresh = store.getEpic(epicId);
        return send(res, 200, {
          ...preview,
          issueUpdated,
          digest: milestonesDigest(fresh.objective || ""),
          nextPicked: store.getNextMilestone(epicId),
          ...milestoneStatus(fresh, store.listWorkstreams({ epicId }), store.provenCriteria(epicId)),
        });
      }

      const planMatch = pathname.match(/^\/v1\/epics\/([^/]+)\/plan$/);
      if (req.method === "POST" && planMatch) {
        const body = await readBody(req);
        const epicId = decodeURIComponent(planMatch[1]);
        let plan = body.plan || body;
        if (needsPlanSeed(plan)) {
          const current = store.getEpic(epicId);
          if (!current) {
            return send(res, 404, { error: "epic not found" });
          }
          const usedKeys = store.listUsedWorkstreamKeys(epicId);
          const lastSeeded = store.getLatestApprovedSeed(epicId)?.milestone || null;
          plan = seedPlanFromEpic(current, {
            milestone: body.milestone || plan.milestone || store.getNextMilestone(epicId) || undefined,
            usedKeys,
            lastSeeded,
            includeReviewers: body.includeReviewers !== false,
          });
        }
        const epic = store.proposePlan(epicId, plan);
        return send(res, 200, {
          epic,
          seeded: Boolean(plan?.seed),
          milestone: plan?.seed?.milestone || null,
          milestones: listMilestoneIds(store.getEpic(epicId)?.objective || ""),
        });
      }

      const approveMatch = pathname.match(/^\/v1\/epics\/([^/]+)\/approve$/);
      if (req.method === "POST" && approveMatch) {
        const body = await readBody(req);
        const epicId = decodeURIComponent(approveMatch[1]);
        const epic = store.approvePlan(epicId, body);
        const approved = store.getApprovedPlan(epicId);
        const streams = store.listWorkstreams({ epicId });
        // Only hub-provision streams that are ready/blocked from this approval
        const fresh = streams.filter((w) =>
          ["ready", "blocked_dependency"].includes(w.state || w.status)
        );
        let hub = null;
        try {
          hub = await provisionHubAfterApprove({
            github: githubAdapter,
            epic,
            workstreams: fresh.map((w) => ({
              ...w,
              reviewsKey: (approved?.plan?.workstreams || []).find((p) => p.key === w.key)
                ?.reviewsKey,
            })),
            plan: approved,
            milestone: approved?.plan?.seed?.milestone || null,
          });
          if (hub?.ok && Array.isArray(hub.children)) {
            for (const c of hub.children) {
              if (c.ok && c.workstreamId) {
                store.bindWorkstreamGithub(c.workstreamId, {
                  githubIssueRef: c.githubIssueRef,
                  githubIssueUrl: c.githubIssueUrl,
                });
              }
            }
          }
        } catch (err) {
          hub = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        return send(res, 200, {
          epic: store.getEpic(epicId),
          hub,
        });
      }

      if (req.method === "GET" && pathname === "/v1/workstreams") {
        const url = new URL(req.url || "/", "http://localhost");
        const epicId = url.searchParams.get("epicId") || undefined;
        return send(res, 200, { workstreams: store.listWorkstreams({ epicId }) });
      }

      const claimMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/claim$/);
      if (req.method === "POST" && claimMatch) {
        const body = await readBody(req);
        const result = store.claimWorkstream(decodeURIComponent(claimMatch[1]), body);
        return send(res, 200, result);
      }

      const mergeMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/merged$/);
      if (req.method === "POST" && mergeMatch) {
        const body = await readBody(req);
        const wsId = decodeURIComponent(mergeMatch[1]);
        const result = store.markMerged(wsId, body);
        const roll = await maybeRollForwardMilestone(store, githubAdapter, result);
        return send(res, 200, { ...result, rollForward: roll });
      }

      const bindGhMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/github$/);
      if (req.method === "POST" && bindGhMatch) {
        const body = await readBody(req);
        const ws = store.bindWorkstreamGithub(decodeURIComponent(bindGhMatch[1]), body);
        return send(res, 200, { workstream: ws });
      }

      const reviewMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/review$/);
      if (req.method === "POST" && reviewMatch) {
        const body = await readBody(req);
        const wsId = decodeURIComponent(reviewMatch[1]);
        const result = store.submitAttemptReview(wsId, body);
        if (result.accepted) {
          const detailed = store.getWorkstream(wsId);
          const epic = store.getEpic(detailed?.epicId);
          const prRef = detailed?.prRef || body.prRef || null;
          const repo = epic?.repo || body.repoFullName;
          if (prRef && repo && typeof githubAdapter.markPullRequestReady === "function") {
            const num = Number(String(prRef).replace(/^.*[#/]/, ""));
            if (Number.isFinite(num) && num > 0) {
              try {
                result.pullReady = await githubAdapter.markPullRequestReady({
                  repoFullName: repo,
                  number: num,
                  labels: ["seos:review-ok"],
                });
                const tag = `[REVIEW-${detailed?.key || "R"}]`;
                const readyUrl = result.pullReady?.pull?.url || prRef;
                if (epic?.githubIssueRef) {
                  await githubAdapter.publishEpicComment({
                    githubIssueRef: epic.githubIssueRef,
                    body: `${tag} Review accepted — PR ready for human merge: ${readyUrl}\n<!-- seos:event:review_ok_${wsId} -->`,
                    dedupeKey: `review_ok:${wsId}:${num}`,
                  });
                }
                if (detailed?.githubIssueRef) {
                  await githubAdapter.publishEpicComment({
                    githubIssueRef: detailed.githubIssueRef,
                    body: `${tag} Ready for human merge (\`seos:review-ok\`).\n<!-- seos:event:review_ok_child_${wsId} -->`,
                    dedupeKey: `review_ok_child:${wsId}:${num}`,
                  });
                }
              } catch (err) {
                result.pullReadyError =
                  err instanceof Error ? err.message : String(err);
              }
            }
          }
          result.autoMerge = await maybeAutoMerge(store, githubAdapter, wsId);
        }
        return send(res, result.accepted ? 200 : 409, result);
      }

      const pauseMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/pause$/);
      if (req.method === "POST" && pauseMatch) {
        const body = await readBody(req);
        const result = store.pauseWorkstream(decodeURIComponent(pauseMatch[1]), body);
        return send(res, 200, result);
      }

      const fixupMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/allow-fixup$/);
      if (req.method === "POST" && fixupMatch) {
        const body = await readBody(req);
        return send(res, 200, {
          workstream: store.allowFixup(decodeURIComponent(fixupMatch[1]), body),
        });
      }

      const rerunMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/rerun$/);
      if (req.method === "POST" && rerunMatch) {
        const body = await readBody(req);
        return send(res, 200, {
          workstream: store.rerunWorkstream(decodeURIComponent(rerunMatch[1]), body),
        });
      }

      const scopeDecisionMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/scope-decision$/);
      if (req.method === "POST" && scopeDecisionMatch) {
        const body = await readBody(req);
        return send(res, 200, store.scopeDecision(decodeURIComponent(scopeDecisionMatch[1]), body));
      }

      const scopeTransferMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/scope\/transfer$/);
      if (req.method === "POST" && scopeTransferMatch) {
        const body = await readBody(req);
        return send(res, 200, store.transferScope(decodeURIComponent(scopeTransferMatch[1]), body));
      }

      const dependsMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/depends-on$/);
      if (req.method === "POST" && dependsMatch) {
        const body = await readBody(req);
        return send(res, 200, store.addDependency(decodeURIComponent(dependsMatch[1]), body));
      }

      if (req.method === "GET" && pathname === "/v1/scope-locks") {
        const locksUrl = new URL(req.url || "/", "http://localhost");
        return send(res, 200, store.listScopeLocks({ epicId: locksUrl.searchParams.get("epicId") || null }));
      }

      if (req.method === "GET" && pathname === "/v1/needs-you") {
        return send(res, 200, store.listNeedsYou());
      }

      const scopeMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/scope$/);
      if (req.method === "POST" && scopeMatch) {
        const body = await readBody(req);
        return send(res, 200, store.widenScope(decodeURIComponent(scopeMatch[1]), body));
      }

      const resumeMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/resume$/);
      if (req.method === "POST" && resumeMatch) {
        const body = await readBody(req);
        const result = store.resumeWorkstream(decodeURIComponent(resumeMatch[1]), body);
        return send(res, 200, result);
      }

      const cancelMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/cancel$/);
      if (req.method === "POST" && cancelMatch) {
        const body = await readBody(req);
        const result = store.cancelWorkstream(decodeURIComponent(cancelMatch[1]), body);
        return send(res, 200, result);
      }

      const restoreMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/restore$/);
      if (req.method === "POST" && restoreMatch) {
        const body = await readBody(req);
        const id = decodeURIComponent(restoreMatch[1]);
        return send(res, 200, restoreWorkstreamForStore(store, id, body, { principal }));
      }

      if (req.method === "GET" && pathname === "/v1/agents") {
        return send(res, 200, {
          ...rosterBoard(store), // agents, plus cloud totals
          identities: store.listAgents(), // logical roles (messaging), not live workers
          asOf: new Date().toISOString(),
        });
      }
      if (req.method === "GET" && pathname === "/v1/usage") {
        return send(res, 200, { observations: store.getUsage() });
      }
      if (req.method === "GET" && pathname === "/v1/intelligence") {
        const epicId = new URL(req.url || "/", "http://localhost").searchParams.get("epicId") || null;
        return send(res, 200, store.engineeringIntelligence({ epicId }));
      }
      if (req.method === "GET" && pathname === "/v1/budgets") {
        return send(res, 200, store.getBudgets());
      }
      if (req.method === "POST" && pathname === "/v1/messages") {
        const body = await readBody(req);
        const result = store.deliverMessage(body);
        return send(res, 200, result);
      }

      const ackMatch = pathname.match(/^\/v1\/messages\/([^/]+)\/ack$/);
      if (req.method === "POST" && ackMatch) {
        const body = await readBody(req);
        const result = store.ackMessage(decodeURIComponent(ackMatch[1]), body);
        return send(res, 200, result);
      }

      if (req.method === "POST" && pathname === "/v1/webhooks/github") {
        const body =
          rawBody != null
            ? (() => {
                try {
                  return JSON.parse(Buffer.from(rawBody).toString("utf8") || "{}");
                } catch {
                  return {};
                }
              })()
            : await readBody(req);
        const deliveryId =
          req.headers["x-github-delivery"] ||
          body.deliveryId ||
          body.id ||
          null;
        const event = req.headers["x-github-event"] || body.event || "ping";
        const result = store.ingestWebhook({
          source: "github",
          deliveryId,
          event,
          payload: body.payload || body,
          actor: body.sender?.login || body.actor || "github-webhook",
        });
        let refreshed = null;
        const whPayload = body.payload || body;
        if (!result.duplicate && event === "issues" && whPayload?.action === "edited" && whPayload.issue) {
          const ref = `${whPayload.repository?.full_name}#${whPayload.issue.number}`;
          refreshed = store.listEpicIdsByIssueRef(ref).map((id) =>
            store.refreshEpicFromIssue(id, {
              title: whPayload.issue.title,
              objective: whPayload.issue.body,
              actor: body.sender?.login || "github-webhook",
            }).changed
          );
        }
        let rollForward = null;
        if (result?.action === "merged" && result?.result?.milestoneComplete) {
          rollForward = await maybeRollForwardMilestone(store, githubAdapter, {
            milestoneComplete: result.result.milestoneComplete,
            workstream: result.result.workstreamId
              ? store.getWorkstream(result.result.workstreamId)
              : null,
          });
        }
        return send(res, result.duplicate ? 200 : 202, {
          ...result,
          rollForward,
          refreshed,
          github: githubAdapter.name,
          hmac: Boolean(githubAdapter.webhookSecret),
        });
      }

      if (req.method === "GET" && pathname === "/v1/webhooks/receipts") {
        return send(res, 200, { receipts: store.listWebhookReceipts() });
      }

      if (req.method === "GET" && pathname === "/v1/github/project") {
        if (typeof githubAdapter.getProject !== "function") {
          return send(res, 501, { error: "project projection unsupported" });
        }
        const result = await githubAdapter.getProject();
        return send(res, result.ok ? 200 : 400, result);
      }

      if (req.method === "GET" && pathname === "/v1/github/board") {
        return send(res, 200, boardSync.status());
      }
      if (req.method === "POST" && pathname === "/v1/github/board/sync") {
        return send(res, 200, await boardSync.runOnce());
      }

      if (req.method === "GET" && pathname === "/v1/backups") {
        return send(res, 200, { dir: backupDir, last: backups.last });
      }
      if (req.method === "POST" && pathname === "/v1/backups/run") {
        const r = await backups.runOnce();
        return send(res, r.ok ? 200 : 500, r);
      }

      if (req.method === "GET" && pathname === "/v1/notify") {
        return send(res, 200, notifier.status());
      }
      if (req.method === "POST" && pathname === "/v1/notify/test") {
        const r = await notifier.sendTest();
        return send(res, r.ok ? 200 : 400, r);
      }
      if (req.method === "POST" && pathname === "/v1/notify/run") {
        return send(res, 200, await notifier.runOnce());
      }

      if (req.method === "POST" && pathname === "/v1/github/project/sync") {
        if (typeof githubAdapter.syncEpicToProject !== "function") {
          return send(res, 501, { error: "project sync unsupported" });
        }
        const body = await readBody(req);
        let githubIssueRef = body.githubIssueRef || null;
        let epicId = body.epicId || null;
        if (epicId && !githubIssueRef) {
          const epic = store.getEpic?.(epicId) || store.listEpics().find((e) => e.id === epicId);
          if (!epic) return send(res, 404, { error: "epic not found" });
          githubIssueRef = epic.githubIssueRef || null;
        }
        if (!githubIssueRef) {
          return send(res, 400, { error: "githubIssueRef or epicId with issue ref required" });
        }
        const result = await githubAdapter.syncEpicToProject({
          epicId,
          githubIssueRef,
          gate: body.gate || "Draft",
          approval: body.approval || "none",
          model: body.model || null,
          budget: body.budget || null,
          priority: body.priority || null,
          role: body.role || null,
          risk: body.risk || null,
        });
        return send(res, result.ok ? 200 : 400, result);
      }

      if (req.method === "POST" && pathname === "/v1/github/project/reconcile") {
        if (typeof githubAdapter.reconcileProject !== "function") {
          return send(res, 501, { error: "project reconcile unsupported" });
        }
        const result = await githubAdapter.reconcileProject();
        return send(res, result.ok ? 200 : 400, result);
      }

      if (req.method === "GET" && pathname === "/v1/lessons") {
        const url = new URL(req.url || "/", "http://localhost");
        return send(res, 200, {
          lessons: store.listLessons({
            epicId: url.searchParams.get("epicId") || undefined,
            workstreamId: url.searchParams.get("workstreamId") || undefined,
          }),
        });
      }

      // P8: proposals from recorded outcomes; only the owner (this token) approves or retires them.
      if (req.method === "GET" && pathname === "/v1/learning") {
        const decided = new Map();
        for (const l of store.listLessons({ limit: 500 })) {
          if (l.kind === "approved_rule" || l.kind === "retired_rule") {
            const pid = l.evidence?.proposalId;
            if (pid && !decided.has(pid)) decided.set(pid, { status: l.kind === "approved_rule" ? "approved" : "retired", checkEpicId: l.evidence?.checkEpicId || null }); // newest first
          }
        }
        const proposals = store
          .listLessons({ limit: 500 })
          .filter((l) => l.kind === "proposal")
          .map((l) => ({
            id: l.id,
            summary: l.summary,
            kind: l.evidence?.kind || "prose",
            target: l.evidence?.target || null,
            reason: l.evidence?.reason || l.evidence?.detail || null,
            count: l.evidence?.count ?? null,
            status: decided.get(l.id)?.status || "proposed",
            checkEpicId: decided.get(l.id)?.checkEpicId || null,
          }));
        return send(res, 200, { proposals, active: store.activeRules() });
      }
      if (req.method === "POST" && pathname === "/v1/learning/analyze") {
        const { proposeLessons, proposeChecks } = await import("./learning.mjs");
        // Checks first: a recurring finding becomes code; prose only for judgment calls.
        const proposals = [
          ...proposeChecks(store.recurringCheckHints(), { orgId: store.orgId }),
          ...proposeLessons(store.engineeringIntelligence(), { orgId: store.orgId }),
        ];
        return send(res, 200, { ...store.recordLessonProposals(proposals), considered: proposals.length });
      }
      {
        const m = /^\/v1\/lessons\/([^/]+)\/decision$/.exec(pathname);
        if (req.method === "POST" && m) {
          const body = await readBody(req);
          const lesson = store.decideLesson(decodeURIComponent(m[1]), { decision: body?.decision, actor: body?.actor || "owner" });
          return send(res, 201, { lesson });
        }
      }
      if (req.method === "POST" && pathname === "/v1/lessons") {
        const body = await readBody(req);
        const lesson = store.recordLesson(body);
        return send(res, 201, { lesson });
      }
      if (req.method === "POST" && pathname === "/v1/usage") {
        const body = await readBody(req);
        const result = store.recordUsage(body);
        return send(res, 200, result);
      }

      if (req.method === "GET" && pathname === "/v1/scheduler/status") {
        const { executionTarget } = await import("@seos/core/scheduler");
        return send(res, 200, {
          ...autoScheduler.status(),
          execution: executionTarget(),
          workers: workerBoard(store).workers,
        });
      }

      if (req.method === "POST" && pathname === "/v1/scheduler/tick") {
        const { createScheduler } = await import("@seos/core/scheduler");
        const body = await readBody(req);
        const scheduler = createScheduler({ store });
        const result = await scheduler.tick(body);
        return send(res, 200, { ...result, auto: autoScheduler.status() });
      }

      // Owner-directed improvements: server-issued preview+confirm, with the same
      // authenticated principal / opt-in steward approvals model as epic approval.
      if (req.method === "GET" && pathname === "/v1/cloud-improvements") {
        const { directedImprovementView } = await import("./directed-improvement.mjs");
        const { cloudTimings } = await import("./store.mjs");
        return send(res,200,directedImprovementView(store,{timings:cloudTimings()}));
      }
      if (req.method === "POST" && pathname === "/v1/cloud-improvements/preview") {
        const { previewDirectedImprovement }=await import("./directed-improvement.mjs");
        return send(res,200,await previewDirectedImprovement(store,githubAdapter,await readBody(req),{principal}));
      }
      if (req.method === "POST" && pathname === "/v1/cloud-improvements/confirm") {
        const { confirmDirectedImprovement }=await import("./directed-improvement.mjs");
        return send(res,200,await confirmDirectedImprovement(store,githubAdapter,await readBody(req),{principal}));
      }

      // Cloud agents (Claude Code, Codex, Cursor sessions) acting as workers through the MCP server.
      if (req.method === "POST" && pathname === "/v1/workers/v2/cloud/claim") {
        const { claimCloudLaunchWithDirectedQueue } = await import("./cloud-worker.mjs");
        return send(res,200,await claimCloudLaunchWithDirectedQueue(store,githubAdapter,await readBody(req)));
      }
      if (req.method === "POST" && pathname === "/v1/workers/v2/cloud/heartbeat") {
        const { heartbeatCloudLaunch } = await import("./cloud-worker.mjs");
        return send(res, 200, heartbeatCloudLaunch(store, await readBody(req)));
      }
      const cloudDone = pathname.match(/^\/v1\/workers\/v2\/cloud\/launches\/([^/]+)\/complete$/);
      if (req.method === "POST" && cloudDone) {
        const { completeCloudLaunch } = await import("./cloud-worker.mjs");
        const body = await readBody(req);
        return send(res, 200, await completeCloudLaunch(store, githubAdapter, decodeURIComponent(cloudDone[1]), body));
      }

      if (req.method === "POST" && pathname === "/v1/workers/v2/heartbeat") {
        const body = await readBody(req);
        const worker = store.upsertWorkerHeartbeat(body);
        // Worker checks this before pushing/publishing so a reclaimed run never writes.
        const launchHeld = body.launchId
          ? store.heartbeatRemoteLaunch(body.launchId, body.id)
          : undefined;
        // A waiting owner request (today only "open the Claude login") rides on the reply.
        const command = store.takeWorkerCommand(body.id) || undefined;
        return send(res, 200, { worker, launchHeld, command });
      }

      const claudeLoginMatch = pathname.match(/^\/v1\/workers\/v2\/([^/]+)\/claude-login$/);
      if (req.method === "POST" && claudeLoginMatch) {
        const body = await readBody(req);
        const workerId = decodeURIComponent(claudeLoginMatch[1]);
        const actor = body.actor || "owner";
        if (body.action === "open") return send(res, 200, store.requestClaudeLogin(workerId, { actor }));
        if (body.action === "done") return send(res, 200, store.clearClaudeLogin(workerId, { actor, reason: "owner says the login is fixed" }));
        return send(res, 400, { error: 'action must be "open" or "done"' });
      }

      if (req.method === "GET" && pathname === "/v1/workers/v2") {
        return send(res, 200, workerBoard(store));
      }

      if (req.method === "GET" && pathname === "/v1/remote-launches") {
        const url = new URL(req.url || "/", "http://localhost");
        const state = url.searchParams.get("state") || undefined;
        const limit = url.searchParams.get("limit") || undefined;
        const workstreamId = url.searchParams.get("workstreamId") || undefined;
        return send(res, 200, {
          launches: store.listRemoteLaunches({ state, limit, workstreamId }),
        });
      }

      if (req.method === "POST" && pathname === "/v1/remote-launches/reclaim") {
        const body = await readBody(req);
        const result = store.reclaimStaleRemoteLaunches({
          maxAgeSeconds: body.maxAgeSeconds,
          hardMaxSeconds: body.hardMaxSeconds,
          staleWorkerSeconds: body.staleWorkerSeconds,
        });
        return send(res, 200, result);
      }

      if (req.method === "POST" && pathname === "/v1/workers/v2/claim") {
        const body = await readBody(req);
        const workerId = body.workerId || body.id;
        if (!workerId) return send(res, 400, { error: "workerId required" });
        if (isCloudWorkerId(workerId)) {
          // Cloud ids claim through /cloud/claim, which keeps reviews and unpushable branches away.
          return send(res, 400, { error: "cloud workers claim through /v1/workers/v2/cloud/claim", code: "use_cloud_claim" });
        }
        store.upsertWorkerHeartbeat({
          id: workerId,
          capabilities: body.capabilities || [],
          busy: false,
          meta: body.meta || {},
          mergeMeta: true,
        });
        const launch = store.claimRemoteLaunch(workerId, {
          repos: Array.isArray(body.repos) ? body.repos : undefined,
        });
        if (!launch) return send(res, 204, {});
        return send(res, 200, { launch });
      }

      const launchDone = pathname.match(/^\/v1\/workers\/v2\/launches\/([^/]+)\/complete$/);
      if (req.method === "POST" && launchDone) {
        const body = await readBody(req);
        const launchId = decodeURIComponent(launchDone[1]);
        const reported = body.result || body;
        const launch = store.getRemoteLaunch(launchId);
        // A worker can report evidence, but only the plane's GitHub lookup can
        // settle a merge. Validate claim holder, repository, marker and branch.
        if (reported.code === "merged_elsewhere" && reported.prRef && launch &&
            store.isRemoteLaunchHeld(launchId, body.workerId)) {
          const ws = store.getWorkstream(launch.workstreamId);
          const repo = store.getEpic(launch.epicId)?.repo;
          const number = mergePrNumber(reported.prRef, repo);
          if (ws && number && (!ws.prRef || ws.prRef === reported.prRef)) {
            const pr = await githubAdapter.getPullRequestState(reported.prRef);
            const marker = "seos:workstream:" + ws.id;
            if (pr?.ok && pr.merged && pr.head === launch.intent?.branch &&
                String(pr.body || "").split(/\s+/).includes(marker) &&
                store.isRemoteLaunchHeld(launchId, body.workerId)) {
              store.bindWorkstreamGithub(ws.id, { prRef: reported.prRef, branch: pr.head });
              const marked = store.markMerged(ws.id, { actor: "github-reconcile" });
              await maybeRollForwardMilestone(store, githubAdapter, marked);
            }
          }
        }
        const result = store.completeRemoteLaunch(launchId, reported, {
          workerId: body.workerId || null,
        });
        if (result?.bind?.review?.targetState === "awaiting_merge") {
          result.autoMerge = await maybeAutoMerge(
            store,
            githubAdapter,
            result.bind.review.targetWorkstreamId
          );
        }
        return send(res, 200, result);
      }

      // Worker → CP live transcript (Runtime attach). Best-effort; never blocks the CLI.
      const launchEvents = pathname.match(/^\/v1\/workers\/v2\/launches\/([^/]+)\/events$/);
      if (req.method === "POST" && launchEvents) {
        const body = await readBody(req);
        const result = store.appendRemoteLaunchStream(
          decodeURIComponent(launchEvents[1]),
          body.events || body.lines || [],
          // Workers send each line twice (summary + `.full` twin), so keep a longer tail.
          { workerId: body.workerId || body.id || null, keep: 1200 }
        );
        return send(res, 200, result);
      }

      const launchChanges = pathname.match(/^\/v1\/workers\/v2\/launches\/([^/]+)\/changes$/);
      if (req.method === "POST" && launchChanges) {
        const body = await readBody(req);
        return send(
          res,
          200,
          store.saveRemoteLaunchChanges(decodeURIComponent(launchChanges[1]), cleanChanges(body.changes), {
            workerId: body.workerId || null,
          })
        );
      }

      const changesView = pathname.match(/^\/v1\/remote-launches\/([^/]+)\/changes$/);
      if (req.method === "GET" && changesView) {
        return send(res, 200, launchChangesView(store, decodeURIComponent(changesView[1])));
      }

      const launchStream = pathname.match(/^\/v1\/remote-launches\/([^/]+)\/events$/);
      if (req.method === "GET" && launchStream) {
        const url = new URL(req.url || "/", "http://localhost");
        const after = url.searchParams.get("after") || url.searchParams.get("afterSeq") || 0;
        const limit = url.searchParams.get("limit") || 200;
        return send(
          res,
          200,
          store.listRemoteLaunchStream(decodeURIComponent(launchStream[1]), {
            afterSeq: after,
            limit,
          })
        );
      }

      if (req.method === "POST" && pathname === "/v1/handoffs") {
        const body = await readBody(req);
        const result = store.promoteHandoff(body);
        return send(res, 200, result);
      }

      if (req.method === "POST" && pathname === "/v1/outbox/flush") {
        const results = await store.processOutbox({ publisher: publishOutbox });
        return send(res, 200, {
          results,
          github: githubAdapter.name,
          published: typeof githubAdapter.listComments === "function"
            ? githubAdapter.listComments().length
            : undefined,
        });
      }

      if (req.method === "GET" && pathname === "/v1/outbox") {
        return send(res, 200, {
          items: store.listOutbox(),
          github: githubAdapter.name,
        });
      }

      if (req.method === "GET" && pathname === "/v1/approvals") {
        const epics = store.listEpics().filter((e) => e.state === "awaiting_approval");
        return send(res, 200, {
          items: epics.map((e) => ({
            id: `plan:${e.id}`,
            kind: "plan",
            title: e.title,
            epicId: e.id,
            status: "pending",
            createdAt: e.updatedAt,
          })),
        });
      }

      if (req.method === "GET" && pathname === "/v1/context") {
        const baseline = JSON.parse(
          readFileSync(join(SPEC_ROOT, "fixtures/baseline.json"), "utf8")
        );
        const csv = readFileSync(
          join(SPEC_ROOT, "fixtures/scenario-output.csv"),
          "utf8"
        ).trim();
        const [headerLine, ...rows] = csv.split("\n");
        const headers = headerLine.split(",");
        const scenarios = rows.map((line) => {
          const cols = line.split(",");
          const row = {};
          headers.forEach((h, i) => {
            row[h] = cols[i];
          });
          return row;
        });
        return send(res, 200, {
          baseline,
          scenarios,
          ledgerSeparated: true,
          freshness: "fixture",
          asOf: baseline.periodEndUtc,
        });
      }

      if (req.method === "GET" && pathname === "/v1/doctor") {
        const mode = process.env.SEOS_V2_MODE || "mock";
        const liveFlag = process.env.SEOS_V2_OPENCODE_LIVE === "1";
        let opencodeProbe = null;
        if (mode === "opencode") {
          try {
            const { probeOpenCode } = await import("@seos/adapter-opencode");
            opencodeProbe = await probeOpenCode();
          } catch (err) {
            opencodeProbe = {
              ok: false,
              error: String(err?.message || err),
              verificationStatus: "failed",
            };
          }
        }
        const goModels = (opencodeProbe?.models || []).filter((m) =>
          String(m).startsWith("opencode-go/")
        );
        return send(res, 200, {
          ok: true,
          v2: true,
          mode,
          capabilities: store.getCapabilities(),
          checks: [
            { name: "sqlite", ok: true },
            {
              name: "scheduler_auto",
              ok: autoScheduler.status().enabled,
              detail: autoScheduler.status().enabled
                ? `on every ${autoScheduler.status().intervalMs}ms (last=${autoScheduler.status().last?.at || "pending"})`
                : "off (SEOS_V2_SCHEDULER_AUTO=0)",
            },
            (() => {
              const exec = String(process.env.SEOS_V2_EXECUTION || "local").toLowerCase();
              const remote = exec === "remote" || exec === "worker";
              const { workers } = workerBoard(store);
              const anyHealthy = workers.some((w) => w.healthy);
              const claimed = remote
                ? store.listRemoteLaunches({ state: "claimed", limit: 50 })
                : [];
              const byWorker = Object.fromEntries(workers.map((w) => [w.id, w]));
              const staleClaimed = claimed.filter((row) => {
                const w = row.claimedBy ? byWorker[row.claimedBy] : null;
                if (!w || !w.healthy) return true;
                const ageMs = Date.now() - Date.parse(row.claimedAt || row.createdAt || 0);
                return Number.isFinite(ageMs) && ageMs > claimLimitMs(row.claimedBy);
              });
              return {
                name: "execution_target",
                ok: !remote || (anyHealthy && staleClaimed.length === 0),
                detail: remote
                  ? `remote — workers healthy=${anyHealthy} (${workers.length} registered); claimed=${claimed.length} staleClaimed=${staleClaimed.length}`
                  : "local (VPS CLIs)",
              };
            })(),
            {
              name: "runtime",
              ok: mode === "mock" || mode === "opencode",
              detail: mode,
            },
            {
              name: "opencode_binary",
              ok: mode !== "opencode" || Boolean(opencodeProbe?.ok),
              detail:
                mode !== "opencode"
                  ? "n/a (not opencode mode)"
                  : opencodeProbe?.ok
                    ? `${opencodeProbe.version || "ok"} (${opencodeProbe.modelCount || 0} models)`
                    : opencodeProbe?.error || "opencode binary missing in runtime",
            },
            {
              name: "opencode_live",
              ok: mode === "opencode" && liveFlag && Boolean(opencodeProbe?.ok),
              detail: !liveFlag
                ? "SEOS_V2_OPENCODE_LIVE=0 — ticks will release leases (fail-closed)"
                : opencodeProbe?.ok
                  ? "live flag on + binary probed"
                  : "live flag on but binary probe failed",
            },
            {
              name: "opencode_go_auth",
              ok: goModels.length > 0,
              detail:
                goModels.length > 0
                  ? `${goModels.length} Go models visible`
                  : "no opencode-go/* models — run `opencode auth login` (free fallbacks still ok)",
            },
            {
              name: "cezar_pin",
              ok: true,
              detail: "cezar-run@0.20.0 (ADR 0002) — live cockpit optional",
            },
            {
              name: "cezar_live",
              ok: process.env.SEOS_V2_CEZAR_LIVE === "1" && Boolean(process.env.CEZAR_BASE_URL),
              detail:
                process.env.SEOS_V2_CEZAR_LIVE === "1" && process.env.CEZAR_BASE_URL
                  ? `CEZAR_BASE_URL=${process.env.CEZAR_BASE_URL}`
                  : "pin locked; set CEZAR_BASE_URL + SEOS_V2_CEZAR_LIVE=1 for cockpit",
            },
            {
              name: "github_live",
              ok: githubAdapter.name === "github-live",
              detail:
                githubAdapter.name === "github-live"
                  ? "GITHUB_TOKEN publish + webhook HMAC ready"
                  : "mock — set SEOS_V2_GITHUB_LIVE=1 + GITHUB_TOKEN + GITHUB_WEBHOOK_SECRET",
            },
            await (async () => {
              const configured = Boolean(githubAdapter.projectConfigured);
              if (!configured) {
                return {
                  name: "github_project",
                  ok: false,
                  detail:
                    "set SEOS_V2_GITHUB_PROJECT_OWNER + SEOS_V2_GITHUB_PROJECT_NUMBER (e.g. mitchelldawkinsjr / 3)",
                };
              }
              if (typeof githubAdapter.getProject !== "function") {
                return { name: "github_project", ok: false, detail: "adapter missing getProject" };
              }
              try {
                const proj = await githubAdapter.getProject();
                return {
                  name: "github_project",
                  ok: Boolean(proj.ok),
                  detail: proj.ok
                    ? `${proj.project.title} #${proj.project.number} (${Object.keys(proj.project.fields || {}).length} fields)`
                    : proj.message || proj.code || "project fetch failed",
                };
              } catch (err) {
                return {
                  name: "github_project",
                  ok: false,
                  detail: String(err?.message || err),
                };
              }
            })(),
            await (async () => {
              const claudeLive = process.env.SEOS_V2_CLAUDE_LIVE === "1";
              let probe = { ok: false, error: "not probed" };
              try {
                const { probeClaude } = await import("@seos/adapter-claude");
                probe = await probeClaude();
              } catch (err) {
                probe = { ok: false, error: String(err?.message || err) };
              }
              return {
                name: "claude_pro",
                ok: claudeLive && probe.ok,
                detail: !claudeLive
                  ? "SEOS_V2_CLAUDE_LIVE=0"
                  : probe.ok
                    ? `Claude CLI ${probe.version || "ok"} (Sonnet/Opus 5.5)`
                    : probe.error || "claude binary missing",
              };
            })(),
            await (async () => {
              const codexLive = process.env.SEOS_V2_CODEX_LIVE === "1";
              let probe = { ok: false, error: "not probed" };
              try {
                const { probeCodex } = await import("@seos/adapter-codex");
                probe = await probeCodex();
              } catch (err) {
                probe = { ok: false, error: String(err?.message || err) };
              }
              return {
                name: "chatgpt_plus_codex",
                ok: codexLive && probe.ok,
                detail: !probe.ok
                  ? "codex CLI not installed — ChatGPT Plus route wired but fail-closed"
                  : !codexLive
                    ? "SEOS_V2_CODEX_LIVE=0"
                    : `Codex CLI ${probe.version || "ok"}`,
              };
            })(),
            { name: "bedrock_ergo", ok: false, detail: "Operation not allowed / model access pending" },
            {
              name: "auto_merge",
              ok: store.getAutoMerge(),
              detail: store.getAutoMerge()
                ? "ON — review-ok PRs squash-merge automatically"
                : "OFF — review-ok PRs wait for a human (toggle on Status)",
            },
            {
              name: "a10_owner_approval",
              ok: true,
              detail: "approved 2026-12-01 — see docs/specs/seos-v2/A10-OWNER-APPROVAL.md",
            },
          ],
        });
      }

      return null;
    } catch (err) {
      const status = err.status || 500;
      return send(res, status, {
        error: err.message || "internal error",
        code: err.code || undefined,
        open: err.open || undefined, // streams that keep an epic from being completed
        files: Array.isArray(err.files) ? err.files : undefined,
      });
    }
  }

  function verifyGithubWebhook(rawBody, signatureHeader) {
    if (typeof githubAdapter.verifyWebhookSignature === "function") {
      return githubAdapter.verifyWebhookSignature(rawBody, signatureHeader);
    }
    return false;
  }

  return {
    enabled: true,
    handle,
    store,
    verifyGithubWebhook,
    githubAdapter,
    autoScheduler,
    boardSync,
    notifier,
    backups,
    planeSync,
  };
}

/**
 * If auto-merge is ON and the stream is awaiting_merge with a PR, squash-merge
 * on GitHub then markMerged. Actor is owner-auto-merge (not an agent — E15).
 */
async function maybeAutoMerge(store, github, workstreamId) {
  if (!workstreamId || !store.getAutoMerge()) {
    return { skipped: true, reason: "auto_merge_off" };
  }
  const ws = store.getWorkstream(workstreamId);
  if (!ws || (ws.state !== "awaiting_merge" && ws.status !== "awaiting_merge")) {
    return { skipped: true, reason: "not_awaiting_merge" };
  }
  if (!ws.prRef) return { skipped: true, reason: "no_pr" };
  const epic = store.getEpic(ws.epicId);
  const repo = epic?.repo;
  const num = mergePrNumber(ws.prRef, repo);
  if (!repo || !num) {
    return { skipped: true, reason: "bad_pr_ref" };
  }
  try {
    const pr = await github.getPullRequestState?.(ws.prRef);
    const approval = approvedMergeHead(store, ws, pr);
    if (!approval.ok) return { skipped: true, reason: approval.reason };
    if (typeof github.markPullRequestReady === "function") {
      const ready = await github.markPullRequestReady({
        repoFullName: repo,
        number: num,
        labels: ["seos:review-ok"],
      });
      if (!ready?.ok) return { ok: false, reason: "ready_failed" };
    }
    if (typeof github.mergePullRequest !== "function") {
      return { ok: false, reason: "merge_unsupported" };
    }
    const finalApproval = approvedMergeHead(store, ws, await github.getPullRequestState?.(ws.prRef));
    if (!finalApproval.ok || finalApproval.sha !== approval.sha || !store.getAutoMerge()) {
      return { skipped: true, reason: finalApproval.reason || "approval_or_setting_changed" };
    }
    const merged = await github.mergePullRequest({
      expectedHeadSha: finalApproval.sha,
      repoFullName: repo,
      number: num,
      method: "squash",
      commitTitle: `${ws.key}: ${ws.title || "SEOS auto-merge"}`,
    });
    if (!merged?.ok || merged.merged !== true) {
      return {
        ok: false,
        reason: merged?.code || "merge_failed",
        message: merged?.message || null,
      };
    }
    const result = store.markMerged(workstreamId, { actor: "owner-auto-merge" });
    const roll = await maybeRollForwardMilestone(store, github, result);
    return { ok: true, merged: true, result, roll, pull: merged.pull || null };
  } catch (err) {
    return {
      ok: false,
      reason: "merge_exception",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * When all implementers on the approved plan are merged, propose (and optionally
 * auto-approve) the next milestone so M2–M5 continue without operator curl.
 */
async function maybeRollForwardMilestone(store, github, mergeResult) {
  const mc = mergeResult?.milestoneComplete;
  if (!mc?.complete) return { rolled: false, reason: "milestone_incomplete" };
  const epicId =
    mergeResult?.workstream?.epicId ||
    store.getWorkstream(mergeResult?.workstream?.id || "")?.epicId;
  // Prefer epic id from workstream row
  let resolvedEpicId = epicId;
  if (!resolvedEpicId && mergeResult?.workstream?.id) {
    resolvedEpicId = store.getWorkstream(mergeResult.workstream.id)?.epicId;
  }
  if (!resolvedEpicId) {
    // markMerged returns workstream without needing id path
    const ws = mergeResult?.workstream;
    resolvedEpicId = ws?.epicId;
  }
  if (!resolvedEpicId) return { rolled: false, reason: "no_epic" };

  const epic = store.getEpic(resolvedEpicId);
  if (!epic) return { rolled: false, reason: "epic_missing" };
  if (epic.state === "completed" || epic.state === "cancelled") return { rolled: false, reason: `epic_${epic.state}` };

  const usedKeys = store.listUsedWorkstreamKeys(resolvedEpicId);
  const lastSeeded = mc.milestone || store.getLatestApprovedSeed(resolvedEpicId)?.milestone;
  let nextPlan;
  try {
    nextPlan = seedPlanFromEpic(epic, {
      milestone: store.getNextMilestone(resolvedEpicId) || undefined,
      usedKeys,
      lastSeeded,
      includeReviewers: true,
    });
  } catch (err) {
    // E_NO_RUNTIME_SCOPE: the owner must declare where the next milestone's code lives.
    return { rolled: false, reason: err.code || "seed_failed", message: err.message };
  }
  if (!nextPlan?.seed?.milestone || nextPlan.seed.milestone === lastSeeded) {
    return {
      rolled: false,
      reason: "no_next_milestone",
      lastSeeded,
      next: nextPlan?.seed?.milestone || null,
    };
  }

  const proposed = store.proposePlan(resolvedEpicId, nextPlan);
  const digest =
    proposed?.plans?.find((p) => !p.approved)?.digest ||
    proposed?.plans?.[0]?.digest;

  let approved = null;
  if (milestoneAutoApprove() && digest) {
    approved = store.approvePlan(resolvedEpicId, {
      digest,
      actor: "owner",
      authorized: true,
    });
    const freshPlan = store.getApprovedPlan(resolvedEpicId);
    const streams = store
      .listWorkstreams({ epicId: resolvedEpicId })
      .filter((w) => ["ready", "blocked_dependency"].includes(w.state || w.status));
    try {
      const hub = await provisionHubAfterApprove({
        github,
        epic: store.getEpic(resolvedEpicId),
        workstreams: streams.map((w) => ({
          ...w,
          reviewsKey: (freshPlan?.plan?.workstreams || []).find((p) => p.key === w.key)
            ?.reviewsKey,
        })),
        plan: freshPlan,
        milestone: freshPlan?.plan?.seed?.milestone || nextPlan.seed.milestone,
      });
      if (hub?.ok) {
        for (const c of hub.children || []) {
          if (c.ok && c.workstreamId) {
            store.bindWorkstreamGithub(c.workstreamId, {
              githubIssueRef: c.githubIssueRef,
              githubIssueUrl: c.githubIssueUrl,
            });
          }
        }
      }
    } catch {
      /* hub best-effort */
    }
    if (epic.githubIssueRef && typeof github.publishEpicComment === "function") {
      await github.publishEpicComment({
        githubIssueRef: epic.githubIssueRef,
        body: `[SEOS] ${lastSeeded || "Milestone"} complete — auto-proposed and approved **${nextPlan.seed.milestone}**. Child work threads created.\n<!-- seos:event:roll_${nextPlan.seed.milestone} -->`,
        dedupeKey: `roll:${resolvedEpicId}:${nextPlan.seed.milestone}`,
      });
    }
  } else if (epic.githubIssueRef && typeof github.publishEpicComment === "function") {
    await github.publishEpicComment({
      githubIssueRef: epic.githubIssueRef,
      body: `[SEOS] ${lastSeeded || "Milestone"} complete — **${nextPlan.seed.milestone}** plan proposed. Approve in console to continue.\n<!-- seos:event:propose_${nextPlan.seed.milestone} -->`,
      dedupeKey: `propose:${resolvedEpicId}:${nextPlan.seed.milestone}`,
    });
  }

  return {
    rolled: true,
    from: lastSeeded,
    to: nextPlan.seed.milestone,
    digest,
    autoApproved: Boolean(approved),
  };
}

// ── WS2 Restore: owner-only, cancelled → waiting_human, audited with reason ──

const RESTORE_FROM = "cancelled";
const RESTORE_TO = "waiting_human";

function restoreError(status, message, code) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

const refuseRestore = () => restoreError(403, "only the owner can restore a cancelled stream", "E08");

function parseJsonOr(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/** Missing, blank, agent and steward actors are all refused; nobody is "owner" by default. */
function assertRestoreActor(actor) {
  if (typeof actor !== "string") throw refuseRestore();
  const a = actor.trim().toLowerCase();
  const stewards = String(process.env.SEOS_V2_STEWARD_ACTORS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!a || a.startsWith("agent") || a.includes("agent:") || stewards.includes(a)) throw refuseRestore();
  return actor.trim();
}

function serializeRestoredWorkstream(db, w) {
  const lease = db.prepare("SELECT * FROM leases WHERE workstream_id = ?").get(w.id);
  const attempt = db
    .prepare("SELECT * FROM attempts WHERE workstream_id = ? ORDER BY created_at DESC LIMIT 1")
    .get(w.id);
  const session = db
    .prepare(
      `SELECT * FROM session_bindings WHERE workstream_id = ? AND status = 'active'
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(w.id);
  const checkpoint = db
    .prepare("SELECT * FROM checkpoints WHERE workstream_id = ? ORDER BY created_at DESC LIMIT 1")
    .get(w.id);
  const cp = checkpoint ? parseJsonOr(checkpoint.payload_json, {}) : null;
  return {
    id: w.id,
    epicId: w.epic_id,
    key: w.key,
    title: w.title,
    role: w.role,
    state: w.state,
    status: w.state,
    agentId: w.agent_id,
    scopeGlobs: parseJsonOr(w.scope_globs, []),
    baseSha: w.base_sha,
    branch: w.branch,
    prRef: w.pr_ref,
    githubIssueRef: w.github_issue_ref || null,
    githubIssueUrl: w.github_issue_url || null,
    fenceToken: w.fence_token,
    version: w.version,
    createdAt: w.created_at,
    updatedAt: w.updated_at,
    lease: lease
      ? { id: lease.id, holder: lease.holder, expiresAt: lease.expires_at, fenceToken: lease.fence_token }
      : null,
    attempt: attempt
      ? {
          id: attempt.id,
          state: attempt.state,
          correlationId: attempt.correlation_id,
          runRef: attempt.external_run_ref,
          updatedAt: attempt.updated_at,
        }
      : null,
    session: session
      ? { id: session.id, sessionRef: session.session_ref, agentId: session.agent_id, status: session.status }
      : null,
    checkpoint: cp
      ? {
          model: cp.model || null,
          runRef: cp.runRef || null,
          sessionRef: cp.sessionRef || null,
          nextAction: cp.nextAction || null,
          savedAt: cp.savedAt || checkpoint.created_at,
        }
      : null,
  };
}

/**
 * Restore a cancelled workstream to waiting_human. One state change, one
 * `restored` event and one audit row in a single IMMEDIATE transaction.
 * Refuses non-owner actors (E08), blank reasons (400), other tenants (404)
 * and any state other than cancelled (409, which also covers duplicate/concurrent retries).
 */
export function restoreWorkstream(
  db,
  { orgId, workstreamId, actor, reason, clock = () => new Date().toISOString(), idFactory } = {}
) {
  if (!db || typeof db.prepare !== "function") throw restoreError(500, "restore requires a database handle");
  if (!orgId) throw restoreError(500, "restore requires an organization id");
  const who = assertRestoreActor(actor);
  if (typeof reason !== "string" || reason.trim() === "") {
    throw restoreError(400, "reason is required to restore a cancelled stream");
  }
  if (typeof workstreamId !== "string" || workstreamId.trim() === "") {
    throw restoreError(400, "workstreamId is required");
  }
  const newId = idFactory || ((prefix) => `${prefix}_${randomUUID().replace(/-/g, "")}`);
  const why = reason.trim();
  const id = workstreamId.trim();

  const run = db.transaction(() => {
    const ws = db.prepare("SELECT * FROM workstreams WHERE id = ? AND org_id = ?").get(id, orgId);
    if (!ws) throw restoreError(404, "workstream not found");
    if (ws.state !== RESTORE_FROM) {
      throw restoreError(409, `cannot restore from ${ws.state}; only cancelled streams can be restored`);
    }
    assertEpicOpen(db, ws.epic_id, `restore ${ws.key}`);
    const ts = clock();
    const update = db
      .prepare("UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ? AND org_id = ? AND state = ?")
      .run(RESTORE_TO, ts, ws.id, orgId, RESTORE_FROM);
    if (update.changes !== 1) throw restoreError(409, "workstream is no longer cancelled");
    db.prepare("DELETE FROM leases WHERE workstream_id = ?").run(ws.id);
    db.prepare("DELETE FROM scope_locks WHERE workstream_id = ?").run(ws.id);
    const seq = db.prepare("SELECT COALESCE(MAX(sequence), 0) AS m FROM events WHERE epic_id = ?").get(ws.epic_id);
    db.prepare(
      `INSERT INTO events(id, org_id, epic_id, workstream_id, sequence, type, visibility, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      newId("evt"),
      orgId,
      ws.epic_id,
      ws.id,
      Number(seq?.m || 0) + 1,
      "restored",
      "epic",
      JSON.stringify({
        summary: `Restored by ${who}: ${why}`,
        actor: who,
        reason: why,
        previousState: RESTORE_FROM,
        state: RESTORE_TO,
      }),
      ts
    );
    db.prepare(
      "INSERT INTO audit_log(id, org_id, actor, action, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
      newId("aud"),
      orgId,
      who,
      "workstream.restore",
      JSON.stringify({
        workstreamId: ws.id,
        epicId: ws.epic_id,
        key: ws.key,
        previousState: RESTORE_FROM,
        state: RESTORE_TO,
        reason: why,
      }),
      ts
    );
    const row = db.prepare("SELECT * FROM workstreams WHERE id = ? AND org_id = ?").get(ws.id, orgId);
    return { workstream: serializeRestoredWorkstream(db, row) };
  });
  return typeof run.immediate === "function" ? run.immediate() : run();
}

/**
 * Router entry for POST /v1/workstreams/:id/restore. Over HTTP the server
 * passes `principal` from the bearer token: only "owner" may restore, and the
 * audit records that identity, never the body's `actor` claim. In-process
 * callers (no principal) must name a non-agent actor.
 */
export function restoreWorkstreamForStore(store, workstreamId, body = {}, { principal } = {}) {
  if (principal !== undefined && principal !== "owner") throw refuseRestore();
  const result = restoreWorkstream(store?.db, {
    orgId: store?.orgId,
    workstreamId,
    actor: principal ?? body?.actor,
    reason: body?.reason,
  });
  if (typeof store?.getWorkstream === "function") {
    const detailed = store.getWorkstream(typeof workstreamId === "string" ? workstreamId.trim() : workstreamId);
    if (detailed) result.workstream = detailed;
  }
  return result;
}
