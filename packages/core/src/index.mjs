import { chooseSessionRoute } from "@seos/context-intelligence/session";

/**
 * Deterministic scheduler helpers. Claims go through the control-plane store
 * so leases/locks/budgets stay transactional (A7).
 */
export function selectReadyWorkstreams(workstreams, { maxConcurrent = 3 } = {}) {
  const active = workstreams.filter((w) =>
    ["leased", "running", "validating", "review"].includes(w.state)
  ).length;
  const slots = Math.max(0, maxConcurrent - active);
  // changes_requested = reviewer asked for a fixup; it re-runs like a ready stream.
  return workstreams
    .filter((w) => w.state === "ready" || w.state === "changes_requested")
    .slice(0, slots);
}

/**
 * C2: rank ready workstreams with session/route policy before claim.
 * Returns { admit: Workstream[], deferred: [{ workstream, decision }] }.
 */
export function rankReadyWorkstreams(
  workstreams,
  {
    maxConcurrent = 3,
    routeSignals = {},
    evaluate = chooseSessionRoute,
    /** Stuck streams (defects on record): repaired before new work takes a slot. */
    firstIds = new Set(),
  } = {}
) {
  const candidates = selectReadyWorkstreams(workstreams, { maxConcurrent: Infinity });
  const admit = [];
  const deferred = [];

  for (const ws of candidates) {
    const signal = {
      currentWarm: Boolean(routeSignals.currentWarm ?? false),
      currentExpectedUsd: routeSignals.currentExpectedUsd,
      coldAlternativeExpectedUsd: routeSignals.coldAlternativeExpectedUsd,
      currentRoleAllowed: routeSignals.currentRoleAllowed !== false,
      sessionCompatible: routeSignals.sessionCompatible !== false,
      newPlanApproved: routeSignals.newPlanApproved !== false,
      quotaConfidence: routeSignals.quotaConfidence || "reported",
      paidAllowed: Boolean(routeSignals.paidAllowed),
      ...(routeSignals.byWorkstreamId?.[ws.id] || {}),
    };
    const decision = evaluate(signal);
    const reject =
      decision?.decision === "park" ||
      decision?.decision === "reject_current" ||
      decision?.decision === "deny_metered" ||
      decision?.decision === "block_pending_approval" ||
      decision?.decision === "zero_inference";
    if (reject) {
      deferred.push({ workstream: ws, decision });
    } else {
      admit.push({ workstream: ws, decision });
    }
  }

  // Stuck repairs first, then retain/warm over cold switches, then workstream key (F before H), then id.
  admit.sort((a, b) => {
    const stuck = Number(firstIds.has(b.workstream.id)) - Number(firstIds.has(a.workstream.id));
    if (stuck !== 0) return stuck;
    const score = (d) =>
      d?.decision === "retain_current" ? 0 : d?.forecast === "warm_probable" ? 1 : 2;
    const diff = score(a.decision) - score(b.decision);
    if (diff !== 0) return diff;
    const keyDiff = String(a.workstream.key || "").localeCompare(
      String(b.workstream.key || "")
    );
    if (keyDiff !== 0) return keyDiff;
    return String(a.workstream.id).localeCompare(String(b.workstream.id));
  });

  const active = workstreams.filter((w) =>
    ["leased", "running", "validating", "review"].includes(w.state)
  ).length;
  const slots = Math.max(0, maxConcurrent - active);
  return {
    admit: admit.slice(0, slots),
    deferred,
    slots,
  };
}

/**
 * Default branch for a workstream. Includes an id suffix so the same key ("A")
 * in two epics on one repo never shares a branch. A branch already bound to the
 * workstream (ws.branch, e.g. from its draft PR) always wins.
 */
export function workstreamBranch(ws = {}) {
  if (ws.branch) return ws.branch;
  const id = String(ws.id || ws.workstreamId || "");
  const key = String(ws.key || ws.workstreamKey || "ws").replace(/[^\w.-]+/g, "-");
  return id ? `seos/${key}-${id.slice(-8)}` : `seos/${key}`;
}

export function assertSingleScheduler(authority = "seos-core") {
  return { authority, duplicateForbidden: true };
}
