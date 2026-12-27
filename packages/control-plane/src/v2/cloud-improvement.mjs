/**
 * The last step of the cloud work queue: when no stream needs fixing or unsticking, a cloud
 * worker can take one SEOS improvement task. It reads what SEOS has learned (undecided Learning
 * proposals, the model-performance numbers, the most common reasons for repeat work), makes one
 * change in the SEOS repository, and hands back a branch. SEOS opens a draft PR and adds a
 * Learning item that points at it. Nothing merges or deploys by itself: the owner decides.
 *
 * Off until SEOS_V2_CLOUD_IMPROVEMENTS_REPO names the repository SEOS lives in. One task at a
 * time across all cloud workers, and at most one every SEOS_V2_CLOUD_IMPROVEMENT_EVERY_H hours
 * (default 24), so it cannot spend a plan's allowance on its own.
 */
import { createHash, randomBytes } from "node:crypto";
import { cloudTimings } from "./store.mjs";
import { RULE_VERSION } from "./learning.mjs";

export const IMPROVEMENT_PREFIX = "imp_";
const BRANCH_RE = /^(?!.*\.\.)(?!.*\/\/)(?!\/)[A-Za-z0-9._/-]{1,200}(?<![/.])$/;

export function improvementSettings(env = process.env) {
  const repo = String(env.SEOS_V2_CLOUD_IMPROVEMENTS_REPO || "").trim();
  // docker-compose passes a missing setting as "", which Number() reads as 0: treat blank as unset.
  const raw = String(env.SEOS_V2_CLOUD_IMPROVEMENT_EVERY_H ?? "").trim();
  const every = raw === "" ? NaN : Number(raw);
  return {
    repo: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? repo : null,
    everyHours: Number.isFinite(every) && every >= 0 ? every : 24,
  };
}

export const isImprovementId = (id) => String(id || "").startsWith(IMPROVEMENT_PREFIX);

class ImprovementError extends Error {
  constructor(message, { status = 400, code = "cloud_improvement" } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const currentKey = (store) => `cloud_improvement:current:${store.orgId}`;
const lastKey = (store) => `cloud_improvement:last:${store.orgId}`;
const readJson = (store, key) => {
  try {
    return JSON.parse(store.getMeta(key) || "null");
  } catch {
    return null;
  }
};

/** The task a worker holds, or null when there is none or it went silent past the cloud limits. */
export function currentImprovement(store, { nowMs = Date.now(), timings = cloudTimings() } = {}) {
  const cur = readJson(store, currentKey(store));
  if (!cur?.id) return null;
  const quiet = nowMs - Date.parse(cur.heartbeatAt || cur.claimedAt);
  const age = nowMs - Date.parse(cur.claimedAt);
  if (quiet > timings.silenceSeconds * 1000 || age > timings.hardMaxSeconds * 1000) return null;
  return cur;
}

/** Undecided Learning proposals, newest first. */
export function undecidedProposals(store, limit = 8) {
  const lessons = store.listLessons({ limit: 300 });
  const decided = new Set(
    lessons.filter((l) => ["approved_rule", "retired_rule"].includes(l.kind)).map((l) => l.evidence?.proposalId).filter(Boolean)
  );
  return lessons
    .filter((l) => l.kind === "proposal" && !decided.has(l.id) && l.evidence?.source !== "cloud-improvement")
    .slice(0, limit)
    .map((l) => ({ id: l.id, summary: l.summary, target: l.evidence?.target || null, count: l.evidence?.count ?? null }));
}

const pctText = (v) => (v === null || v === undefined ? "unknown" : `${Math.round(Number(v) * 100)}%`);

/** What the agent works from: proposals waiting on a decision and the model-performance numbers. */
export function improvementEvidence(store) {
  let intel = {};
  try {
    intel = store.engineeringIntelligence() || {};
  } catch {
    intel = {};
  }
  const byModel = Object.entries(intel.firstPassByStartingModel || {})
    .map(([label, v]) => ({ label, reviewed: v?.reviewedStreams ?? 0, rate: v?.firstPassAcceptance ?? null, attempts: v?.attemptsPerStream ?? null }))
    .sort((a, b) => b.reviewed - a.reviewed)
    .slice(0, 10);
  return {
    proposals: undecidedProposals(store),
    performance: {
      reviewedStreams: intel.reviewedStreams ?? 0,
      firstPassAcceptance: intel.firstPassAcceptance ?? null,
      attemptsPerStream: intel.attemptsPerStream ?? null,
      verificationCompliance: intel.verification?.compliance ?? null,
      postMergeFixRate: intel.postMergeFixRate ?? null,
      byStartingModel: byModel,
      repeatReasons: (intel.repeatReasons || []).slice(0, 6).map((r) => ({ label: r.label, count: r.count })),
    },
  };
}

function hasMaterial(evidence) {
  return evidence.proposals.length > 0 || evidence.performance.repeatReasons.length > 0 || evidence.performance.reviewedStreams > 0;
}

export function improvementBrief(task, { workerId, evidence, timings = cloudTimings() }) {
  const p = evidence.performance;
  const minutes = Math.max(1, Math.floor(timings.silenceSeconds / 60) - 5);
  return [
    `You are SEOS cloud worker ${workerId}, holding SEOS improvement task ${task.id} in ${task.repo}. No work stream needs fixing right now, so this task improves SEOS itself.`,
    "",
    "Steps:",
    `1. Work on branch ${task.branch}, created from origin/${task.baseBranch}. Do not rebase or force-push.`,
    "2. Pick ONE change that the evidence below says would most improve how SEOS runs streams: fewer review rounds, fewer failed or parked runs, or better model routing. Prefer turning a waiting proposal into code (a repository check, a scheduler or prompt fix, a test). Read the SEOS code and tests first.",
    "3. Keep it small and reviewable, add or update tests, update CHANGELOG.md, and run npm test and npm run test:v2.",
    `4. Call seos_worker_heartbeat with launchId ${task.id} at least every ${minutes} minutes. If held is false, stop and push nothing.`,
    `5. Commit and push ${task.branch}, then call seos_worker_complete with launchId ${task.id}, the branch, and a summary whose first line names the change. SEOS opens a draft PR and adds it to Learning for the owner.`,
    "6. Do not merge, deploy, change settings or the VPS, or touch secrets. If nothing is worth changing, call seos_worker_complete with ok false and say why.",
    "",
    "Evidence (from SEOS's own records):",
    `- Reviewed streams: ${p.reviewedStreams}; first-pass acceptance ${pctText(p.firstPassAcceptance)}; attempts per stream ${p.attemptsPerStream === null ? "unknown" : Number(p.attemptsPerStream).toFixed(1)}; check compliance ${pctText(p.verificationCompliance)}; post-merge fix rate ${pctText(p.postMergeFixRate)}.`,
    ...(p.byStartingModel.length ? [`- First-pass acceptance by starting model: ${p.byStartingModel.map((m) => `${m.label} ${pctText(m.rate)} of ${m.reviewed}`).join("; ")}.`] : []),
    ...(p.repeatReasons.length ? [`- Most common reasons for repeat work: ${p.repeatReasons.map((r) => `${r.label} (${r.count})`).join("; ")}.`] : []),
    ...(evidence.proposals.length
      ? ["- Proposals waiting on the owner in Learning:", ...evidence.proposals.map((x) => `  - ${x.summary}${x.target ? ` [${x.target}]` : ""}`)]
      : ["- No proposals are waiting in Learning."]),
  ].join("\n");
}

/**
 * Hand a cloud worker the improvement task, or null when it is off, not in this worker's repos,
 * held by another worker, too soon after the last one, or there is nothing to work from.
 */
export function claimCloudImprovement(store, { workerId, repos = [], prefix = "", env = process.env, nowMs = Date.now() } = {}) {
  const settings = improvementSettings(env);
  if (!settings.repo || !repos.includes(settings.repo)) return null;
  const timings = cloudTimings(env);
  const held = currentImprovement(store, { nowMs, timings });
  if (held) {
    if (held.workerId !== workerId) return null;
    return { task: held, brief: improvementBrief(held, { workerId, evidence: improvementEvidence(store), timings }) };
  }
  const last = readJson(store, lastKey(store));
  if (last?.finishedAt && nowMs - Date.parse(last.finishedAt) < settings.everyHours * 3600_000) return null;
  const evidence = improvementEvidence(store);
  if (!hasMaterial(evidence)) return null;
  const at = new Date(nowMs).toISOString();
  const id = `${IMPROVEMENT_PREFIX}${randomBytes(8).toString("hex")}`;
  const name = `seos-improve/${at.slice(0, 10)}-${id.slice(-6)}`;
  const task = {
    id,
    kind: "improvement",
    workerId,
    repo: settings.repo,
    baseBranch: "main",
    branch: prefix ? `${prefix}${name.replace(/\//g, "-")}` : name,
    claimedAt: at,
    heartbeatAt: at,
  };
  store.setMeta(currentKey(store), JSON.stringify(task));
  return { task, brief: improvementBrief(task, { workerId, evidence, timings }) };
}

export function heartbeatCloudImprovement(store, id, workerId, { nowMs = Date.now() } = {}) {
  const cur = currentImprovement(store, { nowMs });
  if (!cur || cur.id !== id || cur.workerId !== workerId) return false;
  store.setMeta(currentKey(store), JSON.stringify({ ...cur, heartbeatAt: new Date(nowMs).toISOString() }));
  return true;
}

function finish(store, cur, outcome, nowMs) {
  store.setMeta(lastKey(store), JSON.stringify({ id: cur.id, workerId: cur.workerId, outcome, finishedAt: new Date(nowMs).toISOString() }));
  store.setMeta(currentKey(store), "null");
}

const repoOf = (prRef) =>
  (/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/.exec(String(prRef || "")) || /^([^/#\s]+\/[^/#\s]+)#\d+$/.exec(String(prRef || "")) || [])[1]?.toLowerCase() || null;

/** Finish the improvement task: a pushed branch becomes a draft PR plus a Learning item. */
export async function completeCloudImprovement(store, github, id, body = {}, { nowMs = Date.now() } = {}) {
  const workerId = String(body.workerId || "");
  const cur = currentImprovement(store, { nowMs });
  if (!cur || cur.id !== id) {
    const last = readJson(store, lastKey(store));
    if (last?.id === id) return { id, duplicate: true, outcome: last.outcome };
    throw new ImprovementError("improvement task not found or no longer held; push nothing", { status: 409, code: "stale_worker" });
  }
  if (cur.workerId !== workerId) throw new ImprovementError(`task is held by another worker; push nothing`, { status: 409, code: "stale_worker" });
  const summary = String(body.summary || "").trim().slice(0, 4000);
  if (body.ok === false) {
    finish(store, cur, { ok: false, message: String(body.message || "no change made").slice(0, 500) }, nowMs);
    return { id, ok: false };
  }
  const marker = `seos:improvement:${id}`;
  const firstLine = summary.split("\n").find((l) => l.trim())?.replace(/^[-*\s]+/, "").trim().slice(0, 120) || "SEOS improvement";
  let prRef;
  if (body.prRef) {
    if (repoOf(body.prRef) !== cur.repo.toLowerCase()) throw new ImprovementError(`prRef must be a pull request in ${cur.repo}`, { code: "pr_repo_mismatch" });
    const pr = await github.getPullRequestState(body.prRef);
    if (!pr?.ok || pr.merged || pr.state !== "open") throw new ImprovementError(`${body.prRef} is not an open pull request`, { status: 409, code: "pr_not_open" });
    if (!String(pr.body || "").split(/\s+/).includes(marker)) throw new ImprovementError(`add the line ${marker} to the PR body, then complete again`, { code: "pr_missing_marker" });
    prRef = pr.url || body.prRef;
  } else {
    const branch = String(body.branch || "").trim();
    if (!BRANCH_RE.test(branch) || branch === cur.baseBranch) throw new ImprovementError("branch is required: the branch you pushed", { code: "bad_branch" });
    const created = await github.createDraftPullRequest({
      repoFullName: cur.repo,
      head: branch,
      base: cur.baseBranch,
      title: `SEOS improvement: ${firstLine}`,
      body: [
        summary || "(no summary given)",
        "",
        `Proposed by cloud worker ${workerId}${body.model ? ` (${String(body.model).slice(0, 80)})` : ""} from SEOS's Learning and model-performance records. It is a draft for the owner to review; nothing merges or deploys by itself.`,
        "",
        marker,
      ].join("\n"),
    });
    if (!created?.ok) {
      throw new ImprovementError(`could not open the PR from ${branch}: push it with at least one commit ahead of ${cur.baseBranch} (${created?.message || created?.code || "GitHub refused"})`, {
        status: 422,
        code: "pr_create_failed",
      });
    }
    prRef = created.pull.url || created.pull.html_url;
  }
  const lessonId = `les_cloudimp_${createHash("sha256").update(`${store.orgId}|${id}`).digest("hex").slice(0, 16)}`;
  store.recordLessonProposals([
    {
      id: lessonId,
      summary: `Review the SEOS improvement PR: ${firstLine}`.slice(0, 400),
      ruleVersion: RULE_VERSION,
      evidence: { kind: "owner", target: "owner", source: "cloud-improvement", prRef, workerId, taskId: id, count: 1 },
    },
  ]);
  finish(store, cur, { ok: true, prRef }, nowMs);
  return { id, ok: true, prRef, lessonId };
}
