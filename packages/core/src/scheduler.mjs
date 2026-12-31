import { createMockAdapter } from "@seos/adapter-mock";
import { rankReadyWorkstreams, workstreamBranch } from "./index.mjs";
import { createRuntimeAdapter, runtimeMode } from "./runtime.mjs";
import { buildManifest, segmentDigest } from "@seos/context-intelligence";
import { applyModelMatrix } from "./model-matrix.mjs";
export { modelMatrixSettings, validateModelMatrixOverrides } from "./model-matrix.mjs";

/**
 * One scheduling authority: admit ready workstreams through the V2 store,
 * then start runs via the configured runtime adapter — or enqueue for a
 * remote Mac/Linux worker when SEOS_V2_EXECUTION=remote.
 */
export function createScheduler({
  store,
  adapter,
  maxConcurrent = 3,
  routeSignals = {},
  execution = executionTarget(),
} = {}) {
  let runtime = adapter || null;
  let runtimeReady = null;

  async function ensureRuntime() {
    if (runtime) return runtime;
    if (!runtimeReady) {
      runtimeReady = createRuntimeAdapter({ mode: runtimeMode() }).then((r) => {
        runtime = r;
        return r;
      });
    }
    return runtimeReady;
  }

  return {
    get runtime() {
      return runtime || createMockAdapter();
    },
    async tick({ holder = "seos-core", routeSignals: tickSignals } = {}) {
      const remote = execution === "remote";
      const rt = remote ? null : await ensureRuntime();

      let reclaimed = [];
      if (remote && typeof store.reclaimStaleRemoteLaunches === "function") {
        try {
          reclaimed = store.reclaimStaleRemoteLaunches()?.reclaimed || [];
        } catch {
          reclaimed = [];
        }
      }

      store.retireMergedReviewers?.();
      store.releaseOpencodeLimitParks?.();
      const matrix = store.getModelMatrix?.().overrides || {};
      const workstreams = store.listWorkstreams();
      // Cooldown streams with repeated remote launch failures so one bad stream
      // (e.g. H timing out) cannot starve siblings that share scope locks.
      const failureCounts =
        typeof store.countRecentRemoteLaunchFailures === "function"
          ? store.countRecentRemoteLaunchFailures({ windowMs: 45 * 60_000 })
          : {};
      const cooled = new Set(
        Object.entries(failureCounts)
          .filter(([, n]) => Number(n) >= 2)
          .map(([id]) => id)
      );
      const eligible = workstreams.filter((w) => {
        if (!cooled.has(w.id)) return true;
        const readyPeers = workstreams.filter(
          (o) =>
            o.id !== w.id &&
            o.epicId === w.epicId &&
            ["ready", "queued"].includes(o.state || o.status) &&
            !cooled.has(o.id)
        );
        // Keep cooling while a peer can run; otherwise allow retry.
        return readyPeers.length === 0;
      });
      // Unstick before new work: a ready stream with defects on record gets a slot first.
      const firstIds = new Set(
        eligible
          .filter((w) => ["ready", "queued"].includes(w.state || w.status))
          .filter((w) => escalationFor(store.workstreamHistory?.(w.id) || [], w.role).level > 0)
          .map((w) => w.id)
      );
      const ranked = rankReadyWorkstreams(eligible, {
        maxConcurrent: store.maxConcurrentWorkstreams?.() || store.policy?.maxConcurrentWorkstreams || maxConcurrent,
        routeSignals: { ...routeSignals, ...(tickSignals || {}) },
        firstIds,
      });

      const deferred = [];
      for (const id of cooled) {
        if (eligible.some((w) => w.id === id)) continue;
        const ws = workstreams.find((w) => w.id === id);
        if (ws && ["ready", "queued"].includes(ws.state || ws.status)) {
          deferred.push({
            workstreamId: ws.id,
            workstreamKey: ws.key || null,
            decision: "defer",
            reason: `cooldown after ${failureCounts[id] || 2}+ recent launch failures`,
            code: "launch_failure_cooldown",
            ok: false,
            deferred: true,
          });
        }
      }
      for (const item of ranked.deferred) {
        const decision = item.decision || {};
        if (typeof store.recordRouteDecision === "function") {
          store.recordRouteDecision(item.workstream.id, decision);
        }
        deferred.push({
          workstreamId: item.workstream.id,
          workstreamKey: item.workstream.key || null,
          decision: decision.decision,
          reason: decision.reason,
          code: decision.code,
          ok: false,
          deferred: true,
        });
      }

      const workerOk =
        !remote ||
        (typeof store.hasHealthyRemoteWorker === "function" &&
          store.hasHealthyRemoteWorker());

      const launched = [];
      for (const item of ranked.admit) {
        const ws = item.workstream;

        if (remote && !workerOk) {
          deferred.push({
            workstreamId: ws.id,
            workstreamKey: ws.key || null,
            decision: "defer",
            reason: "no healthy remote worker",
            code: "no_remote_worker",
            ok: false,
            deferred: true,
          });
          continue;
        }

        // P5: repeated defects move the stream up the matrix; past the budget it parks for a human.
        // Environment failures never count (they already park as waiting_human).
        const esc = escalationFor(store.workstreamHistory?.(ws.id) || [], ws.role);
        if (esc.park) {
          store.escalate?.(ws.id, { level: "park", reason: esc.reason, nonce: esc.parks });
          deferred.push({ workstreamId: ws.id, workstreamKey: ws.key || null, decision: "park", reason: esc.reason, code: "escalation_exhausted", ok: false, deferred: true });
          continue;
        }

        let claim = null;
        try {
          claim = store.claimWorkstream(ws.id, { holder });
        } catch (err) {
          if (err.status !== 409) throw err;
          // Report instead of silently skipping, so a scope-locked stream doesn't look stuck.
          deferred.push({
            workstreamId: ws.id,
            workstreamKey: ws.key || null,
            decision: "defer",
            reason: err.message,
            code: err.code === "E03" ? "scope_locked" : err.code || "claim_conflict",
            ok: false,
            deferred: true,
          });
          continue;
        }

        const ctx = planContext(store, ws, store.getEpic?.(ws.epicId));
        const risk = classifyWorkstreamRisk(ws, ctx);
        let matrixIntent = abStartingIntent(ws, mapRoleToMatrixIntent(ws.role, { tier: ctx.tier, matrix, risk }));
        if (esc.level > 0) {
          for (let step = 0; step < esc.level; step++) matrixIntent = enforceRiskFloor(escalateIntent(matrixIntent, matrix), risk);
          store.escalate?.(ws.id, { level: esc.level, reason: esc.reason, label: matrixIntent.label, nonce: esc.parks });
        }
        const claudeUntil = Number(store.claudeLimitedUntil?.() || 0);
        if (claudeUntil > Date.now()) {
          if (matrixIntent.provider === "ChatGPT Plus") matrixIntent = codexFallback(matrixIntent, { claudeLimited: true });
          matrixIntent = claudeLimitFallback(matrixIntent, claudeUntil);
        }
        // Last, so no other stand-in can put the launch back on OpenCode while its limit is used up.
        const opencodeUntil = Number(store.opencodeLimitedUntil?.() || 0);
        if (matrixIntent.provider === "OpenCode Go" && opencodeUntil > Date.now()) {
          matrixIntent = opencodeLimitFallback(matrixIntent, { until: opencodeUntil, claudeUntil, avoid: otherSideProvider(store, ws, matrix) });
        }
        const intent = buildLaunchIntent(store, ws, matrixIntent);

        try {
          if (remote) {
            const launch = store.enqueueRemoteLaunch({
              workstreamId: ws.id,
              epicId: ws.epicId,
              correlationId: claim.correlationId,
              leaseId: claim.leaseId,
              attemptId: claim.attemptId,
              intent,
            });
            launched.push({
              workstreamId: ws.id,
              workstreamKey: ws.key || null,
              leaseId: claim.leaseId,
              attemptId: claim.attemptId,
              correlationId: claim.correlationId,
              remoteLaunchId: launch.id,
              ok: true,
              pending: true,
              execution: "remote",
            });
            continue;
          }

          const start = await rt.start(intent, claim.correlationId);

          // Known adapter denial / launch failure — release so a later tick can retry.
          if (start && start.ok === false) {
            const released = store.failLaunch(claim.correlationId, {
              code: start.code || "launch_failed",
              message: start.message || start.code || "launch failed",
            });
            launched.push({
              workstreamId: ws.id,
              workstreamKey: ws.key || null,
              leaseId: claim.leaseId,
              attemptId: claim.attemptId,
              correlationId: claim.correlationId,
              error: start.message || start.code,
              code: start.code || "launch_failed",
              ok: false,
              released: Boolean(released?.released),
            });
            continue;
          }

          const runRef = start?.runRef;
          if (!runRef) {
            // Ambiguous start result — fail closed; do not retry blindly.
            const recovery = store.reconcileLaunch(claim.correlationId);
            launched.push({
              workstreamId: ws.id,
              workstreamKey: ws.key || null,
              leaseId: claim.leaseId,
              attemptId: claim.attemptId,
              correlationId: claim.correlationId,
              ok: false,
              code: "E12",
              recovery,
            });
            continue;
          }

          const bound = store.reconcileLaunch(claim.correlationId, {
            discoveredRunRef: runRef,
          });

          // C1: bind session + checkpoint against approved plan digest when store supports it.
          let session = null;
          let checkpoint = null;
          let contextError = null;
          try {
            const approved =
              typeof store.getApprovedPlan === "function"
                ? store.getApprovedPlan(ws.epicId)
                : null;
            const planDigest = approved?.digest || null;
            if (typeof store.bindSession === "function") {
              session = store.bindSession({
                workstreamId: ws.id,
                agentId: holder,
                sessionRef: start.sessionRef || runRef,
                planDigest,
                manifestDigest: start.manifestDigest || null,
              });
            }
            if (planDigest && typeof store.saveCheckpoint === "function") {
              checkpoint = store.saveCheckpoint(ws.id, {
                planDigest,
                sessionRef: start.sessionRef || runRef,
                runRef,
                model: start.model || null,
                nextAction: start.state === "terminal" ? "done" : "continue",
              });
            }
          } catch (ctxErr) {
            contextError = ctxErr.message || String(ctxErr);
          }

          let finished = null;
          if (
            start.state === "terminal" &&
            typeof store.finishTerminalAttempt === "function"
          ) {
            finished = store.finishTerminalAttempt(ws.id, {
              runRef,
              model: start.model || null,
              actor: holder,
              summary: `Attempt finished for ${ws.key || ws.id}`,
            });
          }

          launched.push({
            workstreamId: ws.id,
            workstreamKey: ws.key || null,
            leaseId: claim.leaseId,
            attemptId: claim.attemptId,
            correlationId: claim.correlationId,
            runRef,
            sessionRef: start.sessionRef,
            model: start.model,
            ok: true,
            bound: bound?.action === "bound" || bound?.action === "reuse",
            sessionId: session?.id || null,
            checkpointId: checkpoint?.id || null,
            contextError,
            execution: "local",
            finished: Boolean(finished && !finished.duplicate),
            unlocked: finished?.unlocked || [],
          });
        } catch (err) {
          // Post-claim exception: uncertain whether the runtime accepted the start.
          const recovery = store.reconcileLaunch(claim.correlationId);
          launched.push({
            workstreamId: ws.id,
            workstreamKey: ws.key || null,
            leaseId: claim.leaseId,
            attemptId: claim.attemptId,
            correlationId: claim.correlationId,
            ok: false,
            code: "E12",
            error: err.message || String(err),
            recovery,
          });
        }
      }
      return {
        launched,
        deferred,
        reclaimed,
        mode: runtimeMode(),
        execution,
        capabilities: rt ? await rt.capabilities() : { remote: true },
      };
    },
  };
}

export function executionTarget(env = process.env) {
  const v = String(env.SEOS_V2_EXECUTION || "local").toLowerCase();
  return v === "remote" || v === "worker" ? "remote" : "local";
}

export function buildLaunchIntent(store, ws, matrixIntent) {
  let epic = null;
  try {
    epic = typeof store.getEpic === "function" ? store.getEpic(ws.epicId) : null;
  } catch {
    epic = null;
  }
  // Keep CLI argv small — huge epic dumps blow OpenCode timeouts without helping the agent.
  const objective = String(epic?.objective || "").slice(0, 900);
  const title = ws.title || ws.key || ws.id;
  const ctx = planContext(store, ws, epic);
  const scopes = Array.isArray(ws.scopeGlobs) ? ws.scopeGlobs.join(", ") : "";
  const hubRef = epic?.githubIssueRef || null;
  const childRef = ws.githubIssueRef || null;
  const isReviewer = String(ws.role || "").toLowerCase() === "reviewer";
  const reviewTarget = isReviewer ? findReviewTarget(store, ws) : null;
  const gateFixup = isReviewer ? null : verificationFixup(store, ws);
  // Whatever the state: a fix round whose run failed, or that was parked and resumed, is back in
  // "ready", and its rejected review is still the latest verdict, so the retry needs the findings too.
  const reviewFixup = isReviewer ? null : reviewFindings(store, ws);
  const fixup = [reviewFixup, gateFixup].filter(Boolean).join("\n\n");
  const retryNote = isReviewer ? null : noChangesNote(store.workstreamHistory?.(ws.id));
  const basePrompt = isReviewer && reviewTarget?.prRef
    ? reviewerPrompt(ws, reviewTarget, epic, objective, planContext(store, { ...ws, key: reviewTarget.key, title: reviewTarget.title }, epic))
    : ws.prompt ||
    [
      `SEOS workstream ${ws.key || ws.id}: ${title}`,
      `Role: ${ws.role || matrixIntent.role}`,
      ctx.task ? `Task (full requirement): ${ctx.task}` : null,
      scopes ? `Scope globs: ${scopes} (only create or edit files matching these; other streams own the rest)` : null,
      epic?.repo ? `Repo: ${epic.repo}` : null,
      hubRef ? `Hub issue: ${hubRef}` : null,
      childRef ? `Work thread: ${childRef}` : null,
      ctx.brief
        ? `Milestone brief (your task is one bullet; Acceptance lines are what the milestone must prove):\n${ctx.brief}`
        : objective
          ? `Epic objective (excerpt):\n${objective}`
          : null,
      "",
      isReviewer
        ? "You are the independent reviewer. Check exact SHA, scope globs, and tests. Do not merge. Post findings on the PR and work thread."
        : `Deliver this workstream's requirement in full. The working directory is already on branch ${workstreamBranch(ws)}: commit your work there. Do not create or switch branches, push, or open a pull request; SEOS pushes this branch and opens the PR. ${
            ctx.deliverable === "runtime"
              ? "This requirement names something that must run: build the working code in your scope and show it running (commands and output). A contract, fixture or offline check alone does not complete it."
              : "Keep to the requirement; do not build adjacent features."
          }`,
      isReviewer
        ? null
        : "If the requirement needs a file outside the scope globs, do not edit that file. Write .seos/scope-gap.json as {\"paths\":[\"needed/path\"],\"reason\":\"why\"} and stop.",
      "When done, summarize what changed in 3–6 bullets: features/behavior, files touched, tests added/updated, and coverage notes if any.",
    ]
      .filter(Boolean)
      .join("\n");
  // P8: only owner-approved rules reach prompts (stable, so they go first for prefix caching).
  const rules = (store.activeRules?.() || []).filter((r) => r.target === (isReviewer ? "reviewer" : "implementer"));
  const lessons = rules.length ? `Owner-approved lessons for this organization:\n${rules.map((r) => `- ${r.summary}`).join("\n")}` : null;
  const risk = classifyWorkstreamRisk(ws, ctx);
  const riskBrief = !isReviewer && risk !== "routine" ? `Risk classification: ${risk}. Before editing, enumerate invariants and dependencies. Implement the smallest coherent slice that satisfies the approved requirement. Trace each changed public entry point through the shared code it calls. For trust boundaries, test an authenticated success and representative refusals using the real entry point. Try stale or substituted evidence and assert that the protected provider, export, or mutation callback was never called. Run the regression through the repository’s normal CI command. Do not invent provider behavior or weaken tests. If scope cannot safely deliver the requirement, report the gap instead of implementing an unsafe substitute.` : null;
  const selfCheck = isReviewer ? null : "Before committing, check the diff against each explicit requirement. Match each requirement to a changed path and a test or direct inspection that would catch it if missing. Run the relevant checks and report the results and any remaining gaps. If an integration reuses an existing route, config or migration, trace it to the exact file and verify the links or wiring called for by the task.";
  const taskPrompt = [basePrompt, riskBrief, selfCheck].filter(Boolean).join("\n\n");
  const stable = [lessons, taskPrompt].filter(Boolean).join("\n\n");
  const delta = [fixup, retryNote].filter(Boolean).join("\n\n");
  const prompt = delta ? `${stable}\n\n${delta}` : stable;

  // P4: a fix-up continues the provider session that wrote the code, if the model is unchanged,
  // sending only the delta. The worker falls back to the full prompt when it can't resume.
  const last = fixup && !isReviewer ? store.latestSession?.(ws.id) : null;
  const resumeSession =
    last?.sessionRef && last.label === matrixIntent.label ? { sessionRef: last.sessionRef, workerId: last.workerId || null } : null;
  const resumePrompt = resumeSession
    ? `${delta}\n\nYou are continuing your earlier session on branch ${workstreamBranch(ws)}: same task and scope. Commit on this branch; do not push or open a PR. ${selfCheck}`
    : null;

  // P6: what this launch's context is made of, by digest, so reuse and drift are measurable.
  let contextManifest = null;
  try {
    const planDigest = store.getApprovedPlan?.(ws.epicId)?.digest;
    const m = buildManifest({
      orgId: store.orgId || "org",
      repoId: epic?.repo || "unknown",
      baseCommit: "origin/main",
      planDigest: /^[a-f0-9]{64}$/.test(planDigest || "") ? planDigest : segmentDigest("no-approved-plan"),
      roleVersion: matrixIntent.role,
      segments: [
        lessons ? { kind: "S0", content: lessons } : null,
        { kind: "S1", content: taskPrompt },
        delta ? { kind: "D1", content: delta } : null,
      ].filter(Boolean),
      sourceRefs: [ws.id],
    });
    contextManifest = {
      manifestDigest: m.manifestDigest,
      segments: m.segments.map((x) => ({ kind: x.kind, digest: x.digest, byteSize: x.byteSize })),
    };
  } catch {
    contextManifest = null; // accounting only: never block a launch on it
  }

  return {
    workstreamId: ws.id,
    workstreamKey: ws.key || null,
    epicId: ws.epicId,
    repo: epic?.repo || null,
    role: ws.role || matrixIntent.role,
    label: matrixIntent.label,
    provider: matrixIntent.provider,
    // e.g. Composer when Cursor is off: shows why a stream ran on its fallback model.
    ...(matrixIntent.fallbackFrom ? { fallbackFrom: matrixIntent.fallbackFrom } : {}),
    ...(matrixIntent.fallbackReason ? { fallbackReason: matrixIntent.fallbackReason } : {}),
    scopeGlobs: ws.scopeGlobs,
    title,
    githubIssueRef: hubRef,
    hubIssueRef: hubRef,
    childIssueRef: childRef,
    workstreamGithubRef: childRef,
    branch: workstreamBranch(ws),
    reviewTarget,
    repair: Boolean(fixup),
    deliverable: ctx.deliverable || null, // "runtime" → the gate proves features in a browser
    prompt,
    ...(resumeSession ? { resumeSession, resumePrompt } : {}),
    contextManifest,
    // Acceptance criteria with a `verify:` command: the worker gate runs them (No LLM).
    ...(!isReviewer && ctx.acceptanceChecks?.length ? { acceptanceChecks: ctx.acceptanceChecks } : {}),
    runnerHint: isReviewer ? "any" : "mac",
  };
}

/** Implementer stream a reviewer covers (plan `reviewsKey`), with its PR/branch. */
export function findReviewTarget(store, ws) {
  try {
    const plan = store.getApprovedPlan?.(ws.epicId)?.plan;
    const key = (plan?.workstreams || []).find((p) => p.key === ws.key)?.reviewsKey;
    if (!key) return null;
    const t = (store.listWorkstreams({ epicId: ws.epicId }) || []).find((w) => w.key === key);
    if (!t) return null;
    return {
      workstreamId: t.id,
      key: t.key,
      title: t.title || t.key,
      prRef: t.prRef || null,
      branch: t.branch || null,
      scopeGlobs: t.scopeGlobs || [],
      verification: store.latestVerification?.(t.id) || null,
      acceptance: (plan?.workstreams || []).find((p) => p.key === key)?.acceptance || [],
      priorReview: store.latestReviewVerdict?.(t.id) || null,
    };
  } catch {
    return null;
  }
}

/**
 * Full task + milestone brief for a stream. The plan's `task` holds the full
 * bullet; older plans only have the truncated title, so match it back to the
 * bullet in the milestone's section of the epic objective.
 */
export function planContext(store, ws, epic) {
  let plan = null;
  try {
    plan = store.getApprovedPlan?.(ws.epicId)?.plan || null;
  } catch {
    plan = null;
  }
  const entry = (plan?.workstreams || []).find((p) => p.key === ws.key) || null;
  const milestone = entry?.milestone || plan?.seed?.milestone || null;
  const brief = milestone ? milestoneSection(epic?.objective, milestone) : null;
  let task = entry?.task || null;
  if (!task && brief) {
    const stem = String(ws.title || "").replace(/…$/, "").trim();
    task = stem
      ? brief
          .split("\n")
          .map((l) => l.replace(/^- \[[ xX]?\]\s+/, "").trim())
          .find((l) => l.startsWith(stem)) || null
      : null;
  }
  return { task, brief, milestone, deliverable: entry?.deliverable || null, acceptance: entry?.acceptance || [], acceptanceChecks: entry?.acceptanceChecks || [], tier: entry?.tier || null };
}

function milestoneSection(objective, id) {
  const text = String(objective || "");
  const re = new RegExp(`^#{2,3}\\s*${id}\\s*[—–:\\-].*$`, "im");
  const m = re.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index);
  const next = rest.slice(m[0].length).search(/\n#{2,3}\s+/);
  return (next === -1 ? rest : rest.slice(0, m[0].length + next)).trim().slice(0, 4000);
}

function reviewerPrompt(ws, t, epic, objective, ctx = {}) {
  return [
    `SEOS review ${ws.key} of workstream ${t.key}: ${t.title}`,
    `You are the independent code reviewer for ${t.prRef}.`,
    `The working directory is a read-only checkout of branch ${t.branch} at the PR head.`,
    ctx.task ? `The workstream's full requirement: ${ctx.task}` : null,
    t.scopeGlobs?.length ? `Approved scope: ${t.scopeGlobs.join(", ")}` : null,
    epic?.repo ? `Repo: ${epic.repo}` : null,
    ctx.brief
      ? `Milestone brief (judge the change against its bullet and the Acceptance lines it touches):\n${ctx.brief}`
      : objective
        ? `Epic objective (excerpt):\n${objective}`
        : null,
    ctx.deliverable === "runtime"
      ? "This requirement names something that must run. If the change only adds docs, contracts, fixtures or offline checks and no working code in scope, the verdict is changes_requested."
      : null,
    ctx.acceptance?.length
      ? `This stream owns acceptance criteria ${ctx.acceptance.join(", ")}: changes_requested unless the PR shows evidence (commands run, output) for each.`
      : null,
    "",
    t.verification
      ? `Pre-review gate: ${t.verification.status} at ${String(t.verification.headSha || "?").slice(0, 12)} (${(t.verification.results || []).map((r) => r.name).join(", ") || "no commands"}). If HEAD differs from that commit, treat the evidence as stale and re-run the checks.`
      : null,
    t.verification?.artifacts?.length && t.verification.proofRef?.commit && epic?.repo
      ? `PROOF FIRST: judge each criterion against this evidence before reading the diff (screenshots per feature, command artifacts):\n${t.verification.artifacts
          .slice(0, 20)
          .map((a) => `- ${a.feature || a.name || a.path}: https://github.com/${epic.repo}/blob/${t.verification.proofRef.commit}/proof/${a.path}`)
          .join("\n")}\nThen read the diff for defects, scope and policy.`
      : null,
    t.verification?.status === "passed"
      ? "Review the change: run `git diff origin/main...HEAD` and read the changed files. The pre-review gate already ran the repo checks at that commit: do not re-run the test suite; run a command only to confirm a specific suspected defect."
      : "Review the change: run `git diff origin/main...HEAD`, read the changed files, and run the relevant tests/checks if the repo has them.",
    "Look for what is expensive to find later: bugs, security and data-loss risks, and engineering decisions that will be costly to change (data model or schema, API contracts, migrations, new dependencies, architecture boundaries). Do not spend the review on style or small refactors.",
    "Check correctness, scope (no files outside the approved scope), tests, and security. Do not edit, commit or push repository files.",
    "If a blocker can be fixed only by editing files outside the approved scope, say that the owner must widen the scope, and name the paths.",
    "Separate reproduced code defects from environment limits. Use matching-head CI for checks the local sandbox cannot run. If evidence for a required criterion is still missing, record it as not_verified with the reason.",
    t.priorReview?.findings?.length && t.priorReview.accepted === false
      ? `TARGETED RE-REVIEW: your previous review requested changes. Check each prior finding first and keep its id (status verified if fixed, reopened if not), then trace changed entry points through their downstream authorization, provider, and data boundaries, including unchanged helpers they now reach. Only a new P0/P1 regression introduced by the fix may block; put new P2/P3 observations in non_blocking_suggestions.\nPrior findings:\n${priorFindingLines(t.priorReview.findings.slice(0, 30))}`
      : null,
    "When done, write your verdict as JSON to .seos/review.json (create the folder), exactly this structure:",
    'Every finding id must be "F-" followed by 3 or more digits (F-001, F-002, ...): keep the prior finding ids listed above and number new findings from the next unused number. Never use "?", null, or any other id format.',
    JSON.stringify({
      schema_version: 1,
      reviewed_commit: "<full SHA of HEAD you reviewed>",
      verdict: "approve | changes_requested",
      coverage_complete: true,
      summary: "2-5 sentences",
      criteria: (t.acceptance || []).map((id) => ({ id, status: "passed | failed | not_verified", evidence: "command + result" })),
      findings: [{ id: "F-001", severity: "P0|P1|P2|P3", blocking: true, criterion: "AC-001 (or omit and set basis)", basis: "defect|security|policy", path: "src/x.ts", line: 12, problem: "what is wrong", expected: "what correct looks like", verification: "how to check the fix", status: "open", check_hint: { kind: "ban|boundary|deprecated|verify_command|type|test|prose", detail: "the rule that would catch this automatically" } }],
      non_blocking_suggestions: ["optional improvements; these never block"],
    }),
    "For each blocking finding, add check_hint: the deterministic check (a banned pattern or import, a deprecated path, a verify command, a type, a test) that would have caught it, so the fix goes into code instead of instructions. Use prose only when it truly needs judgment.",
    "Only P0/P1 findings may block: a failed acceptance criterion, a real defect, a security/data-loss/policy issue, or an engineering decision that is expensive to reverse. At most 5 blocking findings, most severe first. P2/P3 findings are never blocking (SEOS demotes them); style and optional improvements go in non_blocking_suggestions. Approve only if every listed criterion passed and no blocking finding is open.",
  ]
    .filter((l) => l !== null)
    .join("\n");
}

const FINDING_ID = /^F-\d{3,}$/; // same rule as validateReviewResult in @seos/execution-contracts

/** Prior findings as reviewer lines; missing/invalid/duplicate ids get the next unused F-NNN so the reviewer never copies a bad id. */
function priorFindingLines(findings) {
  const used = new Set(findings.map((f) => f?.id).filter((id) => FINDING_ID.test(String(id))));
  let n = 0;
  const nextId = () => {
    let id;
    do id = `F-${String(++n).padStart(3, "0")}`;
    while (used.has(id));
    used.add(id);
    return id;
  };
  const seen = new Set();
  return findings
    .map((f) => {
      const valid = FINDING_ID.test(String(f?.id)) && !seen.has(f.id);
      const id = valid ? f.id : nextId();
      seen.add(id);
      return `- ${id} [${f?.severity || "unknown"}] ${f?.path || ""}: ${f?.issue || ""}`;
    })
    .join("\n");
}

/** The last attempt failed the repo checks: hand this attempt the failing commands, not a fresh start. */
function verificationFixup(store, ws) {
  const v = store.latestVerification?.(ws.id);
  if (!v || v.status !== "failed") return null;
  const failed = (v.results || []).filter((r) => r.class === "defect");
  return [
    `FIXUP: the previous attempt's changes are on this branch${v.headSha ? ` (${String(v.headSha).slice(0, 12)})` : ""} but fail the repository checks. Fix the code (not the checks) and stay within scope.`,
    ...failed.map((r) => `$ ${r.command} (exit ${r.exitCode})\n${String(r.tail || "").slice(-1500)}`),
  ].join("\n");
}

/**
 * An earlier attempt ended without changing a file and nothing has been checked or reviewed since:
 * say so, or the retry gets the same prompt and tends to end the same way.
 */
export function noChangesNote(history = []) {
  let empty = false;
  for (const e of history) {
    if (e.type === "verification" || e.type === "review_verdict") empty = false;
    else if (e.type === "blocker" && (e.payload?.code === "no_changes" || e.payload?.cause === "no_changes")) empty = true;
  }
  if (!empty) return null;
  return [
    "RETRY: an earlier attempt at this task finished without changing any file, so there was nothing to review. A plan or a description is not a result: edit the files.",
    "If the requirement needs a file outside the scope globs, report the scope gap instead of finishing empty.",
    "If the base branch already meets the requirement, add or extend a test in scope that proves it, and name the existing code in your summary. If no such test fits the scope, say exactly what already meets it.",
  ].join("\n");
}

/** Fixup instructions from the latest rejected review of this implementer stream. */
function reviewFindings(store, ws) {
  const v = store.latestReviewVerdict?.(ws.id);
  if (!v || v.accepted !== false) return null;
  const findings = (v.findings || []).filter(isOpenBlockingFinding).slice(0, 30).map((f) => [
    `- ${f.id || "Finding"} [${f.severity || "major"}] ${f.path || "?"}${f.line ? `:${f.line}` : ""} ${f.issue || ""}`,
    f.fix ? `Expected: ${f.fix}` : null,
    f.verification ? `Verify: ${f.verification}` : null,
    f.checkHint?.detail ? `Regression check (${f.checkHint.kind}): ${f.checkHint.detail}` : null,
  ].filter(Boolean).join(" — "));
  const criteria = (v.structured?.criteria || []).filter((criterion) => criterion.status !== "passed");
  return [
    `FIXUP: the reviewer requested changes on ${ws.prRef || "your PR"}${v.headSha ? ` at ${v.headSha}` : ""}. Resolve the open blockers in scope on this branch, preserve verified fixes, and report the check and result for each finding ID.`,
    v.reviewSummary || v.summary ? `Review summary: ${String(v.reviewSummary || v.summary).slice(0, 1500)}` : null,
    findings.length ? "Before the fix, run or add the regression for each executable finding at the public entry point. For a refused operation, assert the side effect did not run. Rerun the same checks after the fix and verify they are reachable from CI." : null,
    findings.length ? `Open blocking findings:\n${findings.join("\n")}` : null,
    criteria.length ? `Acceptance criteria still needing evidence: ${criteria.map(({ id, status }) => `${id} (${status})`).join(", ")}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function isOpenBlockingFinding(finding) {
  return finding && finding.blocking !== false && !["verified", "invalidated", "deferred"].includes(finding.status);
}

/**
 * P5 deterministic escalation from a stream's own outcomes (no LLM). Counts implementation
 * defects since the last owner resume: failed repo checks and rejected (non-conflict) reviews.
 * The first rejected review or second failed implementation run steps up;
 * three defects step up twice. At
 * SEOS_V2_ESCALATION_PARK_AFTER defects (default 4) → park for a human.
 */
export function escalationFor(history = [], role = "", env = process.env) {
  if (String(role || "").toLowerCase().includes("review")) return { level: 0, parks: 0 };
  let defects = 0;
  let rejectedReview = false;
  let parks = 0;
  let repeated = false;
  let securityDefect = false;
  let seen = new Set();
  for (const e of history) {
    const p = e.payload || {};
    if (e.type === "blocker" && p.code === "escalation_exhausted") {
      parks += 1; // the owner resumed after a park: a fresh budget
      defects = 0;
      rejectedReview = false;
      repeated = false;
      securityDefect = false;
      seen = new Set();
    } else if (e.type === "blocker" && p.code === "verification_failed") {
      defects += 1;
    } else if (e.type === "review_verdict" && p.accepted === false && p.kind !== "conflict") {
      const findings = (p.findings || []).filter(isOpenBlockingFinding);
      const missingCriteria = (p.structured?.criteria || []).some((criterion) => criterion.status !== "passed");
      if (p.findings?.length && !findings.length && !missingCriteria) continue;
      defects += 1;
      rejectedReview = true;
      for (const f of findings) {
        if (f.severity === "P0" || (f.severity === "P1" && f.basis === "security")) securityDefect = true;
        if (!f.id) continue;
        if (seen.has(f.id)) repeated = true;
        seen.add(f.id);
      }
    }
  }
  const parkAfter = Math.max(2, Number(env.SEOS_V2_ESCALATION_PARK_AFTER) || 4);
  if (defects >= parkAfter) return { level: 2, park: true, parks, reason: `${defects} failed implementation runs` };
  if (securityDefect) return { level: 2, parks, reason: "critical or blocking security defect" };
  if (defects >= 2 || repeated) {
    return { level: Math.min(2, defects - 1), parks, reason: repeated ? "the same blocking finding was raised twice" : `${defects} failed implementation runs` };
  }
  if (rejectedReview) return { level: 1, parks, reason: "independent review requested changes" };
  return { level: 0, parks };
}

/**
 * One step up for implementers: DeepSeek Flash → Composer → the complex model (Sonnet 5.5, or the
 * SEOS_V2_REVIEWER_FALLBACK stand-in while Claude is exhausted). Other roles unchanged.
 */
export function escalateIntent(intent, matrix = {}) {
  // Stage is independent of the configured label: even when two roles use the
  // same model, the next defect must advance the bounded escalation ladder.
  const eligible = /^(Routine implementation|Daily implementation|Higher-risk implementation|Coordinator|Verification author|Complex verification author)$/.test(intent.role);
  const startsFlash = intent.label === "DeepSeek Flash" || intent.fallbackFrom === "DeepSeek Flash";
  const first = !intent.escalationStage && eligible && startsFlash && intent.risk !== "critical";
  if (first) {
    return { ...withFallbacks(cursorFallback(applyModelMatrix({ role: "Daily implementation", label: "Composer", provider: "Cursor Pro+" }, matrix, "Escalation step 1"))), escalated: true, escalationStage: 1 };
  }
  if (intent.escalationStage === 1 || (!intent.escalationStage && eligible)) {
    const defaultStrong = reviewerMatrixIntent();
    const strong = withFallbacks(process.env.SEOS_V2_REVIEWER_FALLBACK
      ? defaultStrong
      : applyModelMatrix(defaultStrong, matrix, "Escalation step 2"));
    if (strong.label === intent.label && strong.provider === intent.provider) return intent;
    return { role: "Complex implementation", label: strong.label, provider: strong.provider, escalated: true, escalationStage: 2 };
  }
  return intent;
}

/**
 * Reviewer matrix intent. Default Sonnet / Claude Pro.
 * When Claude's rolling window is exhausted, set SEOS_V2_REVIEWER_FALLBACK:
 *   - `codex` | `sol` | `chatgpt` → GPT-6.2 Sol via Codex (preferred stand-in)
 *   - `opencode` | `glm` → GLM 5.3 via OpenCode Go
 * Same `.seos/review.json` contract either way; unset restores Sonnet.
 */
export function routineReviewerIntent() {
  return { role: "Routine reviewer", label: "GPT-6.2 Sol", provider: "ChatGPT Plus" };
}

/** Complex reviewer (Sonnet 5.5) with the existing Claude-exhausted fallbacks. */
export function reviewerMatrixIntent() {
  const fb = String(process.env.SEOS_V2_REVIEWER_FALLBACK || "").toLowerCase().trim();
  if (fb === "codex" || fb === "sol" || fb === "chatgpt") {
    return {
      role: "Complex reviewer",
      label: "GPT-6.2 Sol",
      provider: "ChatGPT Plus",
    };
  }
  if (fb === "opencode" || fb === "glm") {
    return {
      role: "Complex reviewer",
      label: "GLM 5.3",
      provider: "OpenCode Go",
    };
  }
  return {
    role: "Complex reviewer",
    label: "Sonnet 5.5",
    provider: "Claude Pro",
  };
}

/**
 * Role → owner-matrix label/provider.
 * Architect split: `complex-architect` / complex+architect → GPT-6.2 Astra;
 * plain architect → GPT-6.2 Sol. Astra is reserved for high-consequence work
 * (greenfield product spec, multi-agent contracts, security/multi-tenant infra,
 * stack decisions, architecture recovery after failed agents) — set the role
 * explicitly; SEOS does not auto-classify complexity.
 */
/**
 * A used-up OpenCode Go limit moves its launches by itself (opencodeLimitFallback). To keep them off
 * OpenCode Go for another reason, or to choose the stand-in, set SEOS_V2_OPENCODE_FALLBACK:
 *   - `codex` | `sol` | `chatgpt` → GPT-6.2 Sol via ChatGPT Plus
 *   - `claude` | `sonnet` → Sonnet 5.5 via Claude Pro
 * Every OpenCode Go row (GLM 5.3, DeepSeek Flash) moves there; unset restores the matrix.
 */
export function opencodeFallback(intent) {
  if (intent?.provider !== "OpenCode Go") return intent;
  const fb = String(process.env.SEOS_V2_OPENCODE_FALLBACK || "").toLowerCase().trim();
  if (fb === "codex" || fb === "sol" || fb === "chatgpt") return { ...intent, label: "GPT-6.2 Sol", provider: "ChatGPT Plus", fallbackFrom: intent.label };
  if (fb === "claude" || fb === "sonnet") return { ...intent, label: "Sonnet 5.5", provider: "Claude Pro", fallbackFrom: intent.label };
  return intent;
}

/**
 * While ChatGPT Plus's usage limit is spent, set SEOS_V2_CODEX_FALLBACK:
 *   - `claude` | `sonnet` → Sonnet 5.5 via Claude Pro
 *   - `opencode` | `glm` → GLM 5.3 via OpenCode Go
 * Every ChatGPT Plus row (Sol, Astra, and stand-ins routed to Sol) moves there; unset restores the matrix.
 */
export function codexFallback(intent, { claudeLimited = false } = {}) {
  if (intent?.provider !== "ChatGPT Plus") return intent;
  const fb = String(process.env.SEOS_V2_CODEX_FALLBACK || "").toLowerCase().trim();
  // Claude is the spent provider: do not move Sol onto it while the 5-hour window is closed.
  if (claudeLimited && (fb === "claude" || fb === "sonnet")) return intent;
  const from = intent.fallbackFrom || intent.label;
  if (fb === "claude" || fb === "sonnet") return { ...intent, label: "Sonnet 5.5", provider: "Claude Pro", fallbackFrom: from };
  if (fb === "opencode" || fb === "glm") return { ...intent, label: "GLM 5.3", provider: "OpenCode Go", fallbackFrom: from };
  return intent;
}

/** OpenCode Go first, then ChatGPT Plus, so an OpenCode stand-in on Sol still moves off a spent ChatGPT. */
function withFallbacks(intent) {
  return codexFallback(opencodeFallback(intent));
}

/** While Claude's 5-hour window is closed, every Claude Pro launch runs on GPT-6.2 Sol. */
export function claudeLimitFallback(intent, until = 0, now = Date.now()) {
  if (intent?.provider !== "Claude Pro" || !(Number(until) > now)) return intent;
  return { ...intent, label: "GPT-6.2 Sol", provider: "ChatGPT Plus", fallbackFrom: intent.fallbackFrom || intent.label };
}

/**
 * While OpenCode Go's limit is used up (`until`, set by a hit), its launches run on Sonnet 5.5 or
 * GPT-6.2 Sol, with no setting to change. Skips a provider that is spent too (Claude's own window, or
 * one the owner marked spent with a fallback setting) and prefers one other than `avoid`, so the
 * writer and the reviewer of a stream stay on different models where both are open. With everything
 * spent it picks Sol, whose limit parks the stream instead of bouncing it.
 */
export function opencodeLimitFallback(intent, { until = 0, claudeUntil = 0, avoid = null, now = Date.now(), env = process.env } = {}) {
  if (intent?.provider !== "OpenCode Go" || !(Number(until) > now)) return intent;
  const markedSpent = (v) => !["", "off"].includes(String(v || "").toLowerCase().trim());
  const sonnet = { label: "Sonnet 5.5", provider: "Claude Pro" };
  const sol = { label: "GPT-6.2 Sol", provider: "ChatGPT Plus" };
  const open = [
    !(Number(claudeUntil) > now) && !markedSpent(env.SEOS_V2_REVIEWER_FALLBACK) ? sonnet : null,
    !markedSpent(env.SEOS_V2_CODEX_FALLBACK) ? sol : null,
  ].filter(Boolean);
  const pick = open.find((o) => o.provider !== avoid) || open[0] || sol;
  return { ...intent, ...pick, fallbackFrom: intent.fallbackFrom || intent.label, fallbackReason: "opencode_limit" };
}

/** The provider on the other side of a stream's review: who will review it, or for a reviewer, who wrote it last. */
function otherSideProvider(store, ws, matrix) {
  try {
    if (String(ws.role || "").toLowerCase().includes("review")) {
      const target = findReviewTarget(store, ws);
      const label = String((target && store.latestSession?.(target.workstreamId)?.label) || "");
      return /sonnet|opus|claude/i.test(label) ? "Claude Pro" : /gpt/i.test(label) ? "ChatGPT Plus" : null;
    }
    const entry = (store.getApprovedPlan?.(ws.epicId)?.plan?.workstreams || []).find((p) => p.reviewsKey === ws.key);
    return entry ? mapRoleToMatrixIntent(entry.role || "reviewer", { tier: entry.tier || null, matrix }).provider : null;
  } catch {
    return null; // a preference only: never block a launch on it
  }
}

/** Stable [0, 1) bucket per stream (FNV-1a), so every attempt of a stream stays in one A/B arm. */
export function abBucket(id = "") {
  let h = 0x811c9dc5;
  for (const ch of String(id)) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return h / 2 ** 32;
}

/**
 * Composer vs Flash A/B: with SEOS_V2_AB_COMPOSER_SHARE (0..1) and Cursor live, that share of
 * Flash-first streams starts on Composer instead. Intelligence compares first-pass by starting model.
 */
export function abStartingIntent(ws, intent, env = process.env) {
  const share = Number(env.SEOS_V2_AB_COMPOSER_SHARE || 0);
  if (!(share > 0) || env.SEOS_V2_CURSOR_LIVE !== "1" || intent.label !== "DeepSeek Flash" || intent.provider !== "OpenCode Go") return intent;
  return abBucket(ws.id) < share
    ? { ...intent, label: "Composer", provider: "Cursor Pro+", abArm: "composer" }
    : { ...intent, abArm: "flash" };
}

/**
 * Composer runs only where SEOS_V2_CURSOR_LIVE=1 (set it on the control plane and the Mac
 * workers). Until then, Composer rows keep their previous model, GLM 5.3 via OpenCode Go.
 */
export function cursorFallback(intent) {
  if (intent?.provider !== "Cursor Pro+" || process.env.SEOS_V2_CURSOR_LIVE === "1") return intent;
  return { ...intent, label: "GLM 5.3", provider: "OpenCode Go", fallbackFrom: intent.label };
}

export function mapRoleToMatrixIntent(role = "", opts = {}) {
  const base = matrixIntentForRole(role, opts);
  // The existing emergency reviewer fallback takes precedence over saved routing.
  const selected = base.role === "Complex reviewer" && process.env.SEOS_V2_REVIEWER_FALLBACK
    ? base : applyModelMatrix(base, opts.matrix, base.highRisk ? "Complex verification author" : base.role);
  return enforceRiskFloor(withFallbacks(cursorFallback(selected)), opts.risk);
}

// Classification is deliberately conservative and deterministic. Only implementation
// and verification-author roles are routed; review and architect roles stay independent.
const CRITICAL_RISK = /\b(auth(?:entication|orization)?|oauth|consent|identity|invitations?|tenant|tenancy|security|permissions?|secrets?|credential[s]?|rollback|uninstall|revocation|deletion|delete|provider writes?|provisioning|idempotenc\w*)\b/i;
const COMPLEX_RISK = /\b(orchestration|lifecycle|integration|state machines?|migrations?|concurren\w*|recovery|adapters?|shared contracts?|indexes and CI)\b/i;

// The stream's name: a plan title is often the whole checkbox ("WS38 — Client invitations (P0). Split …
// Acceptance: …"), and its long description mentions tenants and auth in nearly every portal stream.
function workstreamName(title = "") {
  return String(title).split(/ \(|\. /)[0];
}

export function classifyWorkstreamRisk(ws = {}, ctx = {}) {
  if (!/implement|verification.author/i.test(String(ws.role || ""))) return "routine";
  const requirement = String(ctx.task || "").split("\n\nOwn only your scope.")[0];
  const named = [workstreamName(ws.title), ...(ws.scopeGlobs || [])].filter(Boolean).join(" ");
  const subject = [ws.title, requirement, ...(ws.scopeGlobs || [])].filter(Boolean).join(" ");
  // Critical only when the stream itself is about a sensitive area (its name or owned paths).
  if (CRITICAL_RISK.test(named)) return "critical";
  // Sensitive words only in the description: complex, not critical (no Sol floor).
  if (CRITICAL_RISK.test(subject)) return "complex";
  if (ctx.tier === "complex" || ["runtime", "scaffold"].includes(ctx.deliverable) || COMPLEX_RISK.test(subject)) return "complex";
  return "routine";
}

export function enforceRiskFloor(intent, risk = "routine") {
  if (risk === "critical" && intent.provider === "OpenCode Go") {
    return { ...codexFallback({ ...intent, label: "GPT-6.2 Sol", provider: "ChatGPT Plus" }), risk, riskFloorApplied: true };
  }
  // Complex (non-critical) work starts on DeepSeek Flash: it is cheap and codes well; a rejected review escalates it.
  return risk === "routine" ? intent : { ...intent, risk };
}

function matrixIntentForRole(role = "", { tier = null } = {}) {
  const r = String(role || "").toLowerCase();
  // Prefer exact owner-budget roles when workstream carries them.
  // Reviews are routine (Sol) unless the plan marks them complex (Sonnet): acceptance owners, scaffolds.
  if (r === "reviewer" || r.includes("reviewer")) {
    return tier === "complex" || r.includes("complex") ? reviewerMatrixIntent() : routineReviewerIntent();
  }
  // Complex architect before plain architect / generic complex.
  if (
    r.includes("complex-architect") ||
    r.includes("complex architect") ||
    (r.includes("complex") && r.includes("architect"))
  ) {
    return {
      role: "Complex architect",
      label: "GPT-6.2 Astra",
      provider: "ChatGPT Plus",
    };
  }
  if (r.includes("architect")) {
    return { role: "Architect", label: "GPT-6.2 Sol", provider: "ChatGPT Plus" };
  }
  if (r.includes("implementation and review") || (r.includes("review") && r.includes("implement"))) {
    return reviewerMatrixIntent();
  }
  if (r.includes("complex") || r.includes("autonomous")) {
    return {
      role: "Complex autonomous workstreams",
      label: "Ergo",
      provider: "Amazon Bedrock",
    };
  }
  if (r.includes("overflow")) {
    return {
      role: "Overflow",
      label: "Best available model",
      provider: "Metered API reserve",
    };
  }
  if (r.includes("learning") || r.includes("analyst")) {
    return { role: "Learning analyst", label: "GPT-6.2 Sol", provider: "ChatGPT Plus" };
  }
  // Explicitly higher-risk verification may start at Composer; otherwise start cheap and escalate on defects.
  if (r.includes("verification")) {
    const highRisk = tier === "complex" || tier === "daily";
    return highRisk
      ? { role: "Verification author", label: "Composer", provider: "Cursor Pro+", highRisk }
      : { role: "Verification author", label: "DeepSeek Flash", provider: "OpenCode Go", highRisk };
  }
  if (r.includes("coord") || r.includes("test") || r.includes("doc") || r.includes("research")) {
    return { role: "Coordinator", label: "DeepSeek Flash", provider: "OpenCode Go" };
  }
  if (r.includes("review")) {
    return tier === "complex" ? reviewerMatrixIntent() : routineReviewerIntent();
  }
  if (tier === "complex" || r === "higher-risk implementation") {
    return { role: "Higher-risk implementation", label: "Composer", provider: "Cursor Pro+" };
  }
  if (tier === "daily" || r === "daily implementation") {
    return { role: "Daily implementation", label: "DeepSeek Flash", provider: "OpenCode Go" };
  }
  return { role: "Routine implementation", label: "DeepSeek Flash", provider: "OpenCode Go" };
}
