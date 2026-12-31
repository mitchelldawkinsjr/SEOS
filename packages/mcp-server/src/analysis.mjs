/**
 * Pure read-side analysis over control-plane data: which work streams are stuck and
 * which need another review. No I/O here, so the rules are easy to test and to read.
 */

export const ACTIVE_STATES = new Set(["queued", "leased", "running", "validating"]);
export const ATTENTION_STATES = new Set(["waiting_human", "failed", "recovery_required", "waiting_quota"]);
const REVIEW_BUSY_STATES = new Set(["ready", "queued", "leased", "running", "validating"]);
const DONE_STATES = new Set(["merged", "cancelled"]);
const OWNER_ONLY_PARKS = new Set(["paused", "escalation_exhausted"]);

/** Compact view of a work stream for tool output. */
export function summarizeWorkstream(ws) {
  return {
    id: ws.id,
    key: ws.key,
    title: ws.title,
    role: ws.role,
    state: ws.state,
    epicId: ws.epicId,
    prRef: ws.prRef || null,
    branch: ws.branch || null,
    scopeGlobs: ws.scopeGlobs || [],
    updatedAt: ws.updatedAt,
    lease: ws.lease ? { holder: ws.lease.holder, expiresAt: ws.lease.expiresAt } : null,
    attemptState: ws.attempt?.state || null,
  };
}

export function groupEventsByWorkstream(events = []) {
  const by = new Map();
  for (const e of events) {
    if (!e?.workstreamId) continue;
    if (!by.has(e.workstreamId)) by.set(e.workstreamId, []);
    by.get(e.workstreamId).push(e);
  }
  for (const list of by.values()) list.sort(compareEvents);
  return by;
}

function compareEvents(a, b) {
  const t = Date.parse(a.createdAt || 0) - Date.parse(b.createdAt || 0);
  return t !== 0 ? t : (a.sequence || 0) - (b.sequence || 0);
}

function minutesSince(iso, now) {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? Math.floor((now - t) / 60_000) : null;
}

/** Why a waiting_human stream is parked: its newest blocker or owner-action review. */
export function parkReason(events = []) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    const p = e.payload || {};
    if (e.type === "blocker") {
      return { type: "blocker", code: p.code || null, summary: p.summary || null, at: e.createdAt };
    }
    if (e.type === "review_verdict" && p.repairDisposition === "owner_action_required") {
      return { type: "review_verdict", code: p.scopeGap ? "scope_gap" : "repair_limit", summary: p.summary || null, at: e.createdAt };
    }
  }
  return { type: null, code: null, summary: null, at: null };
}

/**
 * What a scope park needs, naming the files. `scope` comes from the waiting feed; without it (an
 * older control plane) the newest park event's own list is used.
 */
export function scopeNeeds(park, scope, events = []) {
  if (!scope && park.code !== "scope_gap") return null;
  if (scope) {
    return {
      files: scope.asked || [],
      ...(scope.earlier?.length ? { namedEarlier: scope.earlier } : {}),
      ...(scope.alreadyAllowed?.length ? { alreadyAllowed: scope.alreadyAllowed } : {}),
      ...(scope.requiresInScopeDecision ? { requiresInScopeDecision: true } : {}),
      ...(scope.heldBecause ? { heldBecause: scope.heldBecause } : {}),
      ...(scope.locks?.length ? { heldByOtherStreams: scope.locks.map((l) => ({ file: l.glob, stream: l.key, running: l.running })) } : {}),
    };
  }
  return { files: eventFiles(events.findLast((e) => e.type === park.type) || {}) || [] };
}

/** Files a scope event names, or null. */
export function eventFiles(event) {
  const p = event.payload || {};
  const files = p.scopePaths || p.paths || p.leftOutOfScope || null;
  return Array.isArray(files) && files.length ? files : null;
}

function suggestForPark(park, needs) {
  if (needs?.files.length) {
    return {
      action: "seos_widen_scope",
      globs: needs.files,
      note:
        `The owner has to allow these files first: ${needs.files.join(", ")}. Show them the list, then widen the scope and ` +
        (park.type === "review_verdict" ? "allow one more fixup." : "resume."),
    };
  }
  if (needs?.alreadyAllowed?.length) {
    return {
      action: park.type === "review_verdict" ? "seos_allow_fixup" : "seos_resume",
      note: `Every named file is already in scope (${needs.alreadyAllowed.join(", ")}). Check the review or blocker for any unnamed path; only after the owner confirms an in-scope round, run it${park.type === "review_verdict" ? " with inScope true if required" : ""}. No scope widening is needed for the named files.`,
    };
  }
  if (needs) {
    return {
      action: "seos_widen_scope",
      note: "It needs a scope change, but SEOS found no file name in the request. Read the latest review on its PR and name the files to the owner before asking for an OK.",
    };
  }
  if (park.type === "review_verdict") {
    return {
      action: "seos_allow_fixup",
      note: "Repair limit reached. Allow one more fixup if the owner agrees.",
    };
  }
  if (OWNER_ONLY_PARKS.has(park.code)) {
    return { action: null, note: `Parked for the owner (${park.code}); a steward cannot resume it. Use the Command Center.` };
  }
  return { action: "seos_resume", note: "Resume once the cause is fixed (for launch failures, check the worker first)." };
}

/**
 * Stuck = parked or failed (needs a decision), or active but silent for staleMinutes
 * (frozen: a lease or run that stopped reporting).
 */
export function findStuck(workstreams, eventsByWs, { now = Date.now(), staleMinutes = 120, scopeRequests = new Map() } = {}) {
  const out = [];
  for (const ws of workstreams) {
    const events = eventsByWs.get(ws.id) || [];
    const idle = minutesSince(ws.updatedAt, now);
    if (ws.state === "waiting_human") {
      const park = parkReason(events);
      const needs = scopeNeeds(park, scopeRequests.get(ws.id), events);
      out.push({
        ...summarizeWorkstream(ws),
        kind: "parked",
        reason: park,
        ...(needs ? { needsScope: needs } : {}),
        idleMinutes: idle,
        suggested: suggestForPark(park, needs),
      });
    } else if (ws.state === "failed") {
      out.push({
        ...summarizeWorkstream(ws),
        kind: "failed",
        idleMinutes: idle,
        suggested: { action: "seos_rerun", note: "Re-run once the failure cause is understood." },
      });
    } else if (ws.state === "recovery_required") {
      out.push({
        ...summarizeWorkstream(ws),
        kind: "recovery_required",
        idleMinutes: idle,
        suggested: { action: null, note: "Needs the owner in the Command Center." },
      });
    } else if (ws.state === "waiting_quota") {
      out.push({
        ...summarizeWorkstream(ws),
        kind: "waiting_quota",
        idleMinutes: idle,
        suggested: { action: null, note: "Waiting on provider quota; wait or change routing in the Command Center." },
      });
    } else if (ACTIVE_STATES.has(ws.state) && idle != null && idle >= staleMinutes) {
      const leaseExpired = ws.lease?.expiresAt ? Date.parse(ws.lease.expiresAt) < now : null;
      out.push({
        ...summarizeWorkstream(ws),
        kind: "frozen",
        idleMinutes: idle,
        leaseExpired,
        suggested: {
          action: null,
          note: `No update for ${idle} min in ${ws.state}. Check the worker; the scheduler reclaims expired leases.`,
        },
      });
    }
  }
  return out.sort((a, b) => (b.idleMinutes ?? 0) - (a.idleMinutes ?? 0));
}

/**
 * Needs another review = an implementer whose latest review asked for changes, that has
 * finished a fixup attempt since, with no newer review and no reviewer queued or running.
 */
export function findNeedsReview(workstreams, eventsByWs, { now = Date.now(), graceMinutes = 15 } = {}) {
  const byId = new Map(workstreams.map((w) => [w.id, w]));
  const out = [];
  for (const ws of workstreams) {
    if (String(ws.role || "").toLowerCase() !== "implementer") continue;
    if (DONE_STATES.has(ws.state) || ACTIVE_STATES.has(ws.state)) continue;
    const events = eventsByWs.get(ws.id) || [];
    let lastVerdict = null;
    let lastVerdictIdx = -1;
    events.forEach((e, i) => {
      if (e.type === "review_verdict") {
        lastVerdict = e;
        lastVerdictIdx = i;
      }
    });
    if (!lastVerdict || lastVerdict.payload?.accepted !== false) continue;
    const fixup = events.slice(lastVerdictIdx + 1).filter((e) => e.type === "completed").pop();
    if (!fixup) continue;
    const waited = minutesSince(fixup.createdAt, now);
    if (waited != null && waited < graceMinutes) continue;

    const reviewerId = lastVerdict.payload?.reviewerWorkstreamId || null;
    const reviewer = reviewerId ? byId.get(reviewerId) || null : null;
    if (reviewer && REVIEW_BUSY_STATES.has(reviewer.state)) continue;

    const canRerun = reviewer && (reviewer.state === "completed" || reviewer.state === "failed");
    out.push({
      ...summarizeWorkstream(ws),
      lastReview: {
        at: lastVerdict.createdAt,
        verdict: lastVerdict.payload?.verdict || "changes_requested",
        reviewedSha: lastVerdict.payload?.headSha || null,
        summary: lastVerdict.payload?.summary || null,
      },
      fixupFinishedAt: fixup.createdAt,
      waitingMinutes: waited,
      reviewer: reviewer ? { id: reviewer.id, key: reviewer.key, state: reviewer.state } : null,
      suggested: canRerun
        ? { action: "seos_rerun", workstreamId: reviewer.id, note: `Re-run reviewer ${reviewer.key} on the new commits.` }
        : {
            action: null,
            note: reviewer
              ? `Reviewer ${reviewer.key} is ${reviewer.state}; it should start when its dependency clears.`
              : "No reviewer stream is linked to the last review; check the Command Center.",
          },
    });
  }
  return out.sort((a, b) => (b.waitingMinutes ?? 0) - (a.waitingMinutes ?? 0));
}

export function countByState(workstreams) {
  const counts = {};
  for (const w of workstreams) counts[w.state] = (counts[w.state] || 0) + 1;
  return counts;
}
