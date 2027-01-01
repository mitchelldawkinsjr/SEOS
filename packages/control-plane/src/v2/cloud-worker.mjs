/**
 * Cloud workers: Claude Code, Codex or Cursor cloud sessions that take a SEOS work stream the
 * way a Mac worker does, through the MCP server (they cannot reach the plane's private address).
 *
 * Differences from a Mac worker, all enforced here:
 * - ids start "cloud-" and every call must come from the worker that holds the launch;
 * - they take implementer-side launches only; reviews stay with the attached workers, so a
 *   second model still reviews every change;
 * - they may only be able to push branches with a fixed prefix (Claude Code pushes claude/*),
 *   so they skip fix-ups whose bound branch they could not push to;
 * - they push the branch and the plane opens the draft PR (or checks the PR they opened carries
 *   the stream's marker), so the PR lookup, not the agent's word, settles what gets bound;
 * - they report between tool calls, so the store gives them a longer silence window
 *   (SEOS_V2_CLOUD_SILENCE_S) and run limit (SEOS_V2_CLOUD_HARD_MAX_S).
 *
 * What a cloud worker takes, in order:
 * 1. a fix round already queued: the stream with the most rejected reviews first, then streams
 *    whose earlier launches failed;
 * 2. a parked stream it may unstick (rescueParkedForCloud), when SEOS_V2_CLOUD_STEWARD_ACTOR
 *    names a configured steward and a scheduler slot is free; the fix launch then waits for this
 *    worker for a few minutes, and until it has claimed that launch the worker takes nothing else;
 * 3. an eligible owner-directed improvement before a spontaneous evidence-selected improvement,
 *    sharing the opted-in repository, cadence and one global active improvement lease;
 * 4. only then, new work.
 * Whatever it finishes, it can suggest one change to SEOS (a rule or a repository check); the
 * suggestion waits in Learning for the owner's decision like the analyst's proposals.
 */
import { createHash } from "node:crypto";
import { cloudTimings, isCloudWorkerId } from "./store.mjs";
import { CHECK_KINDS, RULE_VERSION } from "./learning.mjs";
import {
  claimCloudImprovement,
  completeCloudImprovement,
  currentImprovement,
  heartbeatCloudImprovement,
  isImprovementId,
} from "./cloud-improvement.mjs";
import { prepareDirectedClaim } from "./directed-improvement.mjs";

// chatgpt: ChatGPT's agent; codex: Codex cloud tasks. Kept apart so model performance can tell them apart.
export const CLOUD_AGENTS = ["claude-code", "codex", "chatgpt", "cursor", "other"];

// Failure codes a cloud agent may report as they are; anything else becomes cloud_agent_failed.
const AGENT_FAILURE_CODES = new Set(["no_changes", "verification_failed", "verification_env", "worker_shutdown", "cloud_agent_failed"]);

const BRANCH_RE = /^(?!.*\.\.)(?!.*\/\/)(?!\/)[A-Za-z0-9._/-]{1,200}(?<![/.])$/;

export class CloudWorkerError extends Error {
  constructor(message, { status = 400, code = "cloud_worker" } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function cloudWorkerId(agent, session) {
  const a = String(agent || "").toLowerCase();
  if (!CLOUD_AGENTS.includes(a)) throw new CloudWorkerError(`agent must be one of ${CLOUD_AGENTS.join(", ")}`);
  const s = String(session || "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  if (!s) throw new CloudWorkerError("session is required: a short id that stays the same for this agent session");
  return `cloud-${a}-${s}`;
}

/** The agent part of a cloud worker id; "claude-code" and other names with a dash stay whole. */
export function agentOf(workerId) {
  const rest = String(workerId || "").replace(/^cloud-/, "");
  return CLOUD_AGENTS.find((a) => rest === a || rest.startsWith(`${a}-`)) || "other";
}

// Which agent names each sign-in may use, so one app cannot report its work as another's.
const AGENTS_BY_SIGN_IN = {
  "claude.ai": ["claude-code"],
  "claude.com": ["claude-code"],
  "chatgpt.com": ["codex", "chatgpt"],
  // Cursor's web app and cloud agents sign in from www.cursor.com/agents/mcp/oauth/callback.
  "cursor.com": ["cursor"],
  "www.cursor.com": ["cursor"],
};

export function checkAgentMatchesSignIn(agent, via) {
  const allowed = via ? AGENTS_BY_SIGN_IN[via] : null;
  if (allowed && !allowed.includes(agent)) {
    throw new CloudWorkerError(`this session signed in through ${via}; claim as ${allowed.join(" or ")}`, { code: "agent_mismatch" });
  }
}

function requireCloudWorker(workerId) {
  if (!isCloudWorkerId(workerId)) throw new CloudWorkerError("workerId must be a cloud worker id (cloud-<agent>-<session>)");
  return String(workerId);
}

function normalizeRepos(repos) {
  const list = (Array.isArray(repos) ? repos : [])
    .map((r) => String(r || "").trim())
    .filter((r) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r));
  if (!list.length) throw new CloudWorkerError("repos is required: the owner/repo names this session can push to");
  return [...new Set(list)];
}

function normalizePrefix(prefix) {
  const p = String(prefix || "").trim();
  if (!p) return "";
  if (!/^[A-Za-z0-9._-]+\/$/.test(p)) throw new CloudWorkerError('branchPrefix must look like "claude/"');
  return p;
}

const isReviewer = (intent) => String(intent?.role || "").toLowerCase() === "reviewer";

/** The branch this agent should push for the launch, or null when it cannot push the one the stream needs. */
export function cloudBranch(intent, ws, prefix = "") {
  const bound = ws?.prRef ? ws.branch || intent?.branch || null : null;
  if (bound) return !prefix || bound.startsWith(prefix) ? bound : null;
  const planned = String(intent?.branch || `seos/${intent?.workstreamKey || "ws"}-${String(intent?.workstreamId || "").slice(-8)}`);
  if (!prefix || planned.startsWith(prefix)) return planned;
  return `${prefix}${planned.replace(/\//g, "-")}`;
}

function baseBranch(intent) {
  return intent?.baseBranch || "main";
}

/** Lower goes first: queued fix rounds by review rounds, then failed retries, then new work. */
export function cloudPriority(intent, info = {}) {
  if (info.rescuedForMe) return 0;
  if (intent?.repair) return 100 - Math.min(50, Number(info.reviewRounds) || 0);
  if ((Number(info.failedLaunches) || 0) > 0) return 200;
  return 300;
}

const isFixWork = (intent, info) => cloudPriority(intent, info) < 300;

/** The instructions a cloud agent follows, wrapped around the task text the scheduler wrote. */
export function cloudBrief(launch, { branch, workerId, timings = cloudTimings(), reviewRounds = 0, findings = [], prRef = null }) {
  const intent = launch.intent || {};
  const base = baseBranch(intent);
  const minutes = Math.max(1, Math.floor(timings.silenceSeconds / 60) - 5);
  const marker = `seos:workstream:${launch.workstreamId}`;
  return [
    `You are SEOS cloud worker ${workerId}, holding launch ${launch.id} for work stream ${intent.workstreamKey || launch.workstreamId} in ${intent.repo}.`,
    "",
    "How a cloud worker runs this (these steps replace any task line that says SEOS pushes the branch, opens the PR, or that you are already on a branch):",
    `1. Work on branch ${branch}. If origin/${branch} exists, check it out and continue it; otherwise create it from origin/${base}. Merge origin/${base} into it first and resolve any conflicts, keeping both sides' additions. Do not rebase or force-push.`,
    "2. Only create or edit files that match the scope globs below. If the requirement needs a file outside them, do not edit it: call seos_worker_complete with scopeGap (paths and reason) and stop.",
    `3. Call seos_worker_heartbeat at least every ${minutes} minutes while you work, and right before you push. If it says held is false, SEOS took the launch back: stop, and do not push.`,
    "4. Run the repository's checks (the CI commands) and fix failures before you push.",
    `5. Commit and push ${branch} to origin. Do not open a pull request yourself unless you cannot avoid it; if you do, put the line ${marker} in its body.`,
    "6. Call seos_worker_complete with the branch you pushed and a 3 to 6 bullet summary. SEOS opens the draft PR, and a reviewer stream reviews it. Do not merge anything.",
    "7. If you cannot finish, call seos_worker_complete with ok false and a short message, so the stream goes back in the queue.",
    "8. If this stream failed or went round in review because of SEOS itself (an unclear task, a scope that cannot fit the work, a check that cannot pass, a missing tool), add improvement to seos_worker_complete: one concrete change, with target implementer, reviewer, owner or repository (repository needs a check kind and detail). The owner decides whether it is adopted.",
    ...(intent.repair
      ? [
          "",
          `This is a fix round${reviewRounds > 1 ? ` after ${reviewRounds} rejected reviews` : ""}. Read every finding in the task below and on the stream's PR${prRef ? ` (${prRef})` : ""}, fix each open one at its cause, and check the earlier findings stay fixed. Do not patch only the newest finding.`,
          // The scheduler's fix-round task usually lists them already; add them only when it does not.
          ...(findings.length && !/Open blocking findings:/.test(String(intent.prompt || ""))
            ? [
                "Open findings from the latest review:",
                ...findings.map((f) => `- ${f.id || "Finding"} [${f.severity || "?"}] ${f.path || "?"}${f.line ? `:${f.line}` : ""} ${f.issue || ""}${f.fix ? ` Expected: ${f.fix}` : ""}`),
              ]
            : []),
        ]
      : []),
    "",
    `Scope globs: ${(intent.scopeGlobs || []).join(", ") || "(none given)"}`,
    `Base branch: ${base}`,
    "",
    "Task from SEOS:",
    intent.prompt || intent.title || "(no task text)",
  ].join("\n");
}

/** The open findings of the stream's latest rejected review, for a fix round. */
export function openReviewFindings(verdict) {
  if (!verdict || verdict.accepted !== false) return [];
  return (Array.isArray(verdict.findings) ? verdict.findings : [])
    .filter((f) => f && f.blocking !== false && !["verified", "invalidated", "deferred"].includes(f.status))
    .slice(0, 30)
    .map((f) => ({
      id: f.id || null,
      severity: f.severity || null,
      path: f.path || null,
      line: f.line ?? null,
      issue: f.issue ? String(f.issue).slice(0, 1000) : null,
      fix: f.fix ? String(f.fix).slice(0, 1000) : null,
      verification: f.verification ? String(f.verification).slice(0, 500) : null,
    }));
}

function launchView(launch, branch) {
  const intent = launch.intent || {};
  return {
    id: launch.id,
    workstreamId: launch.workstreamId,
    epicId: launch.epicId,
    workstreamKey: intent.workstreamKey || null,
    title: intent.title || null,
    role: intent.role || "implementer",
    repo: intent.repo || null,
    baseBranch: baseBranch(intent),
    branch,
    scopeGlobs: intent.scopeGlobs || [],
    repair: Boolean(intent.repair),
    reviewRounds: Number(launch.reviewRounds) || 0,
    prRef: launch.prRef || null,
    reviewFindings: launch.reviewFindings || [],
    acceptanceChecks: (intent.acceptanceChecks || []).map((c) => ({ id: c.id || null, text: c.text || null, verify: c.verify || null })),
  };
}

/** Register (or refresh) a cloud worker and hand it the oldest launch it can take. */
export function claimCloudLaunch(store, body = {}, { directedProof = null } = {}) {
  const workerId = body.workerId ? requireCloudWorker(body.workerId) : cloudWorkerId(body.agent, body.session);
  const repos = normalizeRepos(body.repos);
  const prefix = normalizePrefix(body.branchPrefix);
  const agent = agentOf(workerId);
  const via = body.via ? String(body.via).toLowerCase().slice(0, 100) : null;
  checkAgentMatchesSignIn(agent, via);
  store.upsertWorkerHeartbeat({
    id: workerId,
    capabilities: ["v2-remote", "cloud"],
    busy: false,
    meta: {
      kind: "cloud",
      agent,
      hostname: `${agent} cloud`,
      runtime: agent,
      v2: true,
      branchPrefix: prefix || null,
      ...(via ? { via } : {}),
      ...(body.model ? { model: String(body.model).slice(0, 80) } : {}),
    },
    mergeMeta: true,
  });
  // A worker holding the improvement task gets it back, like a held launch.
  const heldImprovement = currentImprovement(store);
  if (heldImprovement?.workerId === workerId) return improvementAnswer(store, workerId, repos, prefix, directedProof);
  const canTake = (intent, ws) => !isReviewer(intent) && cloudBranch(intent, ws, prefix) !== null;
  // A worker whose rescued stream is still waiting for its launch takes nothing else:
  // not another parked stream, and not other queued fix or new work.
  const pendingMine = store.pendingCloudRescues().find((r) => r.workerId === workerId) || null;
  const forPendingRescue = (intent, info) =>
    !pendingMine || Boolean(info?.rescuedForMe) || intent?.workstreamId === pendingMine.workstreamId;
  // Fix work first; then try to unstick a parked stream; new work only when neither applies.
  let launch = store.claimRemoteLaunch(workerId, {
    repos,
    accept: (intent, ws) => canTake(intent, ws) && forPendingRescue(intent, ws) && (pendingMine || isFixWork(intent, ws)),
    rank: cloudPriority,
  });
  if (!launch && pendingMine) {
    // Its earlier rescue has not reached the queue yet: wait for that one, take nothing else.
    return {
      workerId,
      launch: null,
      rescued: { ...pendingMine, pending: true },
      retryAfterSeconds: 20,
      note: `${pendingMine.key} is still waiting for its launch, which SEOS holds for you. Claim again shortly; nothing else was resumed.`,
    };
  }
  if (!launch) {
    const rescued = store.rescueParkedForCloud(workerId, { repos, actor: cloudStewardActor() });
    if (rescued?.pending) {
      // Its earlier rescue has not reached the queue yet: wait for that one, take nothing else.
      return {
        workerId,
        launch: null,
        rescued,
        retryAfterSeconds: 20,
        note: `${rescued.key} is still waiting for its launch, which SEOS holds for you. Claim again shortly; nothing else was resumed.`,
      };
    }
    if (rescued) {
      return {
        workerId,
        launch: null,
        rescued,
        retryAfterSeconds: 20,
        note: `${rescued.key} was ${rescued.how === "fixup" ? "given a fix round" : "resumed"} for you. SEOS queues its launch within a minute and holds it for you; claim again shortly.`,
      };
    }
    // Nothing to fix: improve SEOS itself before starting new work, when that is turned on.
    const improvement = improvementAnswer(store, workerId, repos, prefix, directedProof);
    if (improvement) return improvement;
    launch = store.claimRemoteLaunch(workerId, { repos, accept: canTake, rank: cloudPriority });
  }
  const timings = cloudTimings();
  if (!launch) {
    return {
      workerId,
      launch: null,
      retryAfterSeconds: 30,
      note: "Nothing to fix or start in these repos. SEOS queues work when a stream is ready and a slot is free; claim again later.",
    };
  }
  const ws = store.getWorkstream(launch.workstreamId);
  const branch = cloudBranch(launch.intent, ws, prefix);
  if (!branch) {
    // Held claims come back unfiltered; give one back that this worker cannot push.
    store.completeRemoteLaunch(launch.id, { ok: false, code: "worker_shutdown", message: "cloud worker cannot push the stream's branch" }, { workerId });
    return { workerId, launch: null, retryAfterSeconds: 30, note: "The held launch needs a branch this session cannot push; it went back in the queue." };
  }
  store.heartbeatRemoteLaunch(launch.id, workerId);
  const reviewRounds = store.rejectedReviewCount(launch.workstreamId);
  const findings = launch.intent?.repair ? openReviewFindings(store.latestReviewVerdict(launch.workstreamId)) : [];
  const prRef = ws?.prRef || null;
  return {
    workerId,
    launch: launchView({ ...launch, reviewRounds, reviewFindings: findings, prRef }, branch),
    brief: cloudBrief(launch, { branch, workerId, timings, reviewRounds, findings, prRef }),
    heartbeatEverySeconds: Math.max(60, timings.silenceSeconds - 300),
    maxRunSeconds: timings.hardMaxSeconds,
  };
}

function improvementAnswer(store, workerId, repos, prefix, directedProof) {
  const got = claimCloudImprovement(store, { workerId, repos, prefix, directedProof });
  if (!got) return null;
  if (got.retry) return { workerId, launch: null, retryAfterSeconds: 20, note: "Directed queue or lease changed during verification; claim again. No improvement grant consumed." };
  const timings = cloudTimings();
  const { task } = got;
  return {
    workerId,
    launch: { id: task.id, kind: "improvement", repo: task.repo, baseBranch: task.baseBranch, branch: task.branch, role: "implementer",
      ...(task.directedTaskId ? { directedTaskId: task.directedTaskId, title: task.title, scopeGlobs: task.scopeGlobs, startHead: task.startHead, prRef: task.prRef } : {}) },
    brief: got.brief,
    heartbeatEverySeconds: Math.max(60, timings.silenceSeconds - 300),
    maxRunSeconds: timings.hardMaxSeconds,
  };
}

/** HTTP/native claim path: remote proof is read here, never accepted from a worker's request body.
 * The ordinary synchronous claim still takes fix/rescue work first; the proof just enables an
 * explicitly directed improvement if that slot is reached. */
export async function claimCloudLaunchWithDirectedQueue(store,github,body={}) {
  const workerId=body.workerId?requireCloudWorker(body.workerId):cloudWorkerId(body.agent,body.session);
  const repos=normalizeRepos(body.repos),prefix=normalizePrefix(body.branchPrefix);
  checkAgentMatchesSignIn(agentOf(workerId),body.via?String(body.via).toLowerCase().slice(0,100):null);
  const directedProof=currentImprovement(store)?null:await prepareDirectedClaim(store,github,{repos,prefix});
  return claimCloudLaunch(store,body,{directedProof});
}

/** The steward identity cloud rescues use; empty (the default) turns rescues off. */
function cloudStewardActor(env = process.env) {
  return String(env.SEOS_V2_CLOUD_STEWARD_ACTOR || "").trim().toLowerCase() || null;
}

/** Liveness for a held launch. `held: false` means stop and push nothing. */
export function heartbeatCloudLaunch(store, body = {}) {
  const workerId = requireCloudWorker(body.workerId);
  if (!body.launchId) throw new CloudWorkerError("launchId is required");
  store.upsertWorkerHeartbeat({ id: workerId, busy: true, meta: {}, mergeMeta: true });
  if (isImprovementId(body.launchId)) {
    const held = heartbeatCloudImprovement(store, String(body.launchId), workerId);
    if (!held) store.upsertWorkerHeartbeat({ id: workerId, busy: false, meta: {}, mergeMeta: true });
    return { workerId, launchId: String(body.launchId), held };
  }
  const held = store.heartbeatRemoteLaunch(String(body.launchId), workerId);
  if (body.note) {
    try {
      store.appendRemoteLaunchStream(String(body.launchId), [{ kind: "status", text: String(body.note).slice(0, 500) }], { workerId });
    } catch {
      /* the progress line is best-effort; the heartbeat above already counted */
    }
  }
  if (!held) store.upsertWorkerHeartbeat({ id: workerId, busy: false, meta: {}, mergeMeta: true });
  return { workerId, launchId: String(body.launchId), held };
}

function repoOf(prRef) {
  const m = /github\.com\/([^/]+\/[^/]+)\/pull\/\d+/.exec(String(prRef || "")) || /^([^/#\s]+\/[^/#\s]+)#\d+$/.exec(String(prRef || ""));
  return m ? m[1].toLowerCase() : null;
}

function prBody({ intent, launch, summary, agent, model }) {
  return [
    `SEOS work stream **${intent.workstreamKey || launch.workstreamId}**: ${intent.title || ""}`.trim(),
    "",
    summary ? String(summary).slice(0, 4000) : "(no summary given)",
    "",
    `Built by a cloud worker (${agent}${model ? `, ${model}` : ""}). A SEOS reviewer stream reviews this PR before it can merge.`,
    intent.childIssueRef ? `Work thread: ${intent.childIssueRef}` : null,
    "",
    `seos:workstream:${launch.workstreamId}`,
  ]
    .filter((l) => l !== null)
    .join("\n");
}

const IMPROVEMENT_TARGETS = ["implementer", "reviewer", "owner", "repository"];

/** Check an agent's suggestion and shape it as a Learning proposal; throws on a bad one. */
export function improvementProposal(improvement, { orgId = "org", repo, workerId, launch }) {
  const summary = String(improvement?.summary || "").replace(/\s+/g, " ").trim();
  if (summary.length < 20 || summary.length > 400) {
    throw new CloudWorkerError("improvement.summary must say the change in 20 to 400 characters", { code: "bad_improvement" });
  }
  const target = String(improvement?.target || "").toLowerCase();
  if (!IMPROVEMENT_TARGETS.includes(target)) {
    throw new CloudWorkerError(`improvement.target must be one of ${IMPROVEMENT_TARGETS.join(", ")}`, { code: "bad_improvement" });
  }
  const why = String(improvement?.why || "").replace(/\s+/g, " ").trim().slice(0, 500) || null;
  let evidence;
  if (target === "repository") {
    const kind = String(improvement?.kind || "");
    const detail = String(improvement?.detail || "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (!CHECK_KINDS.includes(kind) || !detail) {
      throw new CloudWorkerError(`a repository improvement needs kind (${CHECK_KINDS.join(", ")}) and detail`, { code: "bad_improvement" });
    }
    evidence = { kind, target, repo, detail };
  } else {
    evidence = { kind: target === "owner" ? "owner" : "prose", target };
  }
  const id = `les_cloud_${createHash("sha256").update(`${orgId}|${target}|${summary.toLowerCase()}`).digest("hex").slice(0, 16)}`;
  return {
    id,
    summary,
    ruleVersion: RULE_VERSION,
    evidence: { ...evidence, reason: why, count: 1, source: "cloud-worker", workerId, workstreamId: launch.workstreamId, launchId: launch.id },
  };
}

function recordImprovement(store, body, ctx) {
  if (!body.improvement) return null;
  const proposal = improvementProposal(body.improvement, { orgId: store.orgId, ...ctx });
  const { created } = store.recordLessonProposals([proposal]);
  return { id: proposal.id, duplicate: !created.includes(proposal.id) };
}

/**
 * Finish a held launch. Success needs a pushed branch (the plane opens the draft PR) or a PR
 * the agent opened that carries the stream's marker. Problems the agent can fix (branch not
 * pushed, wrong PR) come back as errors without failing the launch.
 */
export async function completeCloudLaunch(store, github, launchId, body = {}) {
  const workerId = requireCloudWorker(body.workerId);
  if (isImprovementId(launchId)) {
    const out = await completeCloudImprovement(store, github, String(launchId), { ...body, workerId });
    store.upsertWorkerHeartbeat({ id: workerId, busy: false, meta: {}, mergeMeta: true });
    return out;
  }
  const launch = store.getRemoteLaunch(String(launchId));
  if (!launch) throw new CloudWorkerError("launch not found", { status: 404, code: "not_found" });
  if (["done", "failed"].includes(launch.state)) return { launch, duplicate: true };
  if (!store.isRemoteLaunchHeld(launch.id, workerId)) {
    throw new CloudWorkerError(`launch is not held by ${workerId}; push nothing`, { status: 409, code: "stale_worker" });
  }
  const intent = launch.intent || {};
  const agent = agentOf(workerId);
  const model = body.model ? String(body.model).slice(0, 80) : `${agent} cloud`;
  const runRef = `cloud:${workerId}:${launch.id}`;
  const base = { runRef, sessionRef: body.sessionRef ? String(body.sessionRef).slice(0, 200) : runRef, model };
  const repo = String(store.getEpic(launch.epicId)?.repo || intent.repo || "");
  // Validate the suggestion before anything changes, so a bad one costs the agent one retry.
  if (body.improvement) improvementProposal(body.improvement, { orgId: store.orgId, repo, workerId, launch });
  const suggest = () => recordImprovement(store, body, { repo, workerId, launch });

  if (body.ok === false) {
    const code = AGENT_FAILURE_CODES.has(String(body.code)) ? String(body.code) : "cloud_agent_failed";
    const result = store.completeRemoteLaunch(launch.id, { ok: false, code, message: String(body.message || "cloud agent did not finish").slice(0, 500), model }, { workerId });
    return { ...result, improvement: suggest() };
  }

  if (body.scopeGap) {
    const paths = (Array.isArray(body.scopeGap.paths) ? body.scopeGap.paths : []).slice(0, 20).map((p) => String(p).slice(0, 200));
    const reason = String(body.scopeGap.reason || "requirement needs files outside the approved scope").slice(0, 500);
    const result = store.completeRemoteLaunch(launch.id, { ok: true, ...base, state: "terminal", finished: true, scopeGap: { paths, reason } }, { workerId });
    return { ...result, improvement: suggest() };
  }

  const ws = store.getWorkstream(launch.workstreamId);
  if (!repo) throw new CloudWorkerError("the stream's repository is unknown", { status: 409, code: "no_repo" });
  const marker = `seos:workstream:${launch.workstreamId}`;
  let prRef = null;
  let branch = null;

  if (body.prRef) {
    if (repoOf(body.prRef) !== repo.toLowerCase()) throw new CloudWorkerError(`prRef must be a pull request in ${repo}`, { code: "pr_repo_mismatch" });
    if (ws?.prRef && ws.prRef !== body.prRef) throw new CloudWorkerError(`this stream already has ${ws.prRef}; push to its branch ${ws.branch || ""} instead`, { status: 409, code: "pr_mismatch" });
    const pr = await github.getPullRequestState(body.prRef);
    if (!pr?.ok) throw new CloudWorkerError(`could not read ${body.prRef}: ${pr?.message || pr?.code || "lookup failed"}`, { status: 502, code: "pr_lookup_failed" });
    if (pr.merged || pr.state !== "open") throw new CloudWorkerError(`${body.prRef} is not open`, { status: 409, code: "pr_not_open" });
    if (!String(pr.body || "").split(/\s+/).includes(marker)) {
      throw new CloudWorkerError(`add the line ${marker} to the PR body, then complete again`, { code: "pr_missing_marker" });
    }
    prRef = pr.url || body.prRef;
    branch = pr.head;
  } else {
    branch = String(body.branch || "").trim();
    if (!BRANCH_RE.test(branch) || branch === baseBranch(intent)) {
      throw new CloudWorkerError("branch is required: the branch you pushed (not the base branch)", { code: "bad_branch" });
    }
    if (ws?.prRef) {
      if (ws.branch && branch !== ws.branch) {
        throw new CloudWorkerError(`this stream's PR is on ${ws.branch}; push your commits there`, { status: 409, code: "branch_mismatch" });
      }
      prRef = ws.prRef;
    } else {
      const found = await github.findWorkstreamPullRequest({ repo, workstreamId: launch.workstreamId });
      if (found?.ok && found.pr && found.pr.state === "open" && !found.pr.merged && found.pr.head === branch) {
        prRef = found.pr.url;
      } else {
        const created = await github.createDraftPullRequest({
          repoFullName: repo,
          head: branch,
          base: baseBranch(intent),
          title: `[${intent.workstreamKey || "WS"}] ${intent.title || "SEOS workstream"}`,
          body: prBody({ intent, launch, summary: body.summary, agent, model: body.model }),
        });
        if (!created?.ok) {
          throw new CloudWorkerError(
            `could not open the PR from ${branch}: push the branch with at least one commit ahead of ${baseBranch(intent)}, then complete again (${created?.message || created?.code || "GitHub refused"})`,
            { status: 422, code: "pr_create_failed" }
          );
        }
        prRef = created.pull.url || created.pull.html_url;
      }
    }
  }

  // The PR may have taken a while; make sure the claim survived before binding anything.
  if (!store.isRemoteLaunchHeld(launch.id, workerId)) {
    throw new CloudWorkerError("SEOS took the launch back while the PR was checked; nothing was bound", { status: 409, code: "stale_worker" });
  }
  store.bindWorkstreamGithub(launch.workstreamId, { prRef, branch, githubIssueRef: intent.childIssueRef || null });
  const result = store.completeRemoteLaunch(
    launch.id,
    { ok: true, ...base, state: "terminal", finished: true, prRef, branch, summary: body.summary ? String(body.summary).slice(0, 4000) : null },
    { workerId }
  );
  return { ...result, prRef, branch, improvement: suggest() };
}
