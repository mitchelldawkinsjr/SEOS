/**
 * WS1 — the waiting-on-owner feed.
 *
 * `GET /v1/needs-you` returns one row per thing waiting on the owner:
 *   - a plan proposed on an epic (unapproved),
 *   - a stream parked for a scope gap, a rejected review at the repair limit,
 *     launch failures, a pause, or a broken verification environment,
 *   - a stream whose review passed and waits for a human merge,
 *   - a worker whose Claude login lapsed.
 *
 * Every row carries a stable id, its park reason, a non-empty summary, an ISO
 * `since`, a non-negative `ageSeconds` matching `asOf - since`, and the action
 * that clears it. Rows are scoped to the store's organization; each waiting
 * stream and each unapproved plan appears at most once.
 */
import { WorkstreamState } from "@seos/execution-contracts";
import { scopePathsFromReview } from "../v2/store.mjs";

export const FEED_REASONS = Object.freeze({
  plan: "plan_approval",
  scope: "scope_gap",
  review: "review_rejected",
  launchFailures: "launch_failures",
  paused: "paused",
  verificationEnv: "verification_env",
  awaitingMerge: "awaiting_merge",
  claudeLogin: "claude_login",
});

function now() {
  return new Date().toISOString();
}

function parseJson(s, fallback = null) {
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}

function normalizeScope(globs) {
  return [...new Set((globs || []).map((g) => String(g).trim()).filter(Boolean))];
}

function scopeCovers(scope, glob) {
  return scope.some(
    (s) => s === glob || (s.endsWith("/**") && glob.startsWith(s.slice(0, -2)))
  );
}

/** ISO timestamp normalised to whole seconds so `Date.parse` of a Date matches it. */
function isoOr(value, fallback) {
  const raw = typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : fallback;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  return new Date(Math.floor(ms / 1000) * 1000).toISOString();
}

function ageSecondsOf(asOfMs, since) {
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) return 0;
  return Math.max(0, Math.floor((asOfMs - sinceMs) / 1000));
}

function parkHistory(db, workstreamId, limit = 10) {
  return db
    .prepare(
      `SELECT id, type, payload_json, created_at FROM events WHERE workstream_id = ?
         AND (type = 'blocker'
              OR (type = 'review_verdict' AND json_extract(payload_json, '$.repairDisposition') = 'owner_action_required'))
       ORDER BY created_at DESC, sequence DESC LIMIT ?`
    )
    .all(workstreamId, limit)
    .map((r) => ({
      id: r.id,
      type: r.type,
      payload: parseJson(r.payload_json, {}),
      createdAt: r.created_at,
    }));
}

/** One word for why a stream was parked, so repeats can be compared. */
function parkCode(ev) {
  if (ev.type === "review_verdict") return ev.payload?.scopeGap ? "scope_gap" : "review_rejected";
  return ev.payload?.code || "blocker";
}

/** Why auto-scope left this park for the owner, if it looked at it. */
function autoScopeSkipReason(db, workstreamId, parkEventId) {
  if (!parkEventId) return null;
  const row = db
    .prepare(
      `SELECT payload_json FROM events WHERE workstream_id = ? AND json_extract(payload_json, '$.code') = 'auto_scope_skipped'
         AND json_extract(payload_json, '$.parkEventId') = ? ORDER BY sequence DESC LIMIT 1`
    )
    .get(workstreamId, parkEventId);
  if (!row) return null;
  const m = String(parseJson(row.payload_json, {}).summary || "").match(/left for the owner \((.*)\)$/s);
  return m ? m[1] : null;
}

function lockHolder(db, orgId, workstreamId, epicId, glob) {
  const row = db
    .prepare(
      `SELECT l.resource_key, w.id, w.key, w.state, w.epic_id,
              EXISTS(SELECT 1 FROM leases WHERE workstream_id = w.id) AS leased
       FROM scope_locks l JOIN workstreams w ON w.id = l.workstream_id
       WHERE l.org_id = ? AND l.resource_key = ? AND l.workstream_id <> ?
         AND l.repo_id = (SELECT repo_id FROM epics WHERE id = ? AND org_id = ?)`
    )
    .get(orgId, glob, workstreamId, epicId, orgId);
  if (!row) return null;
  return {
    glob: row.resource_key,
    workstreamId: row.id,
    key: row.key,
    state: row.state,
    epicId: row.epic_id,
    running:
      Boolean(row.leased) ||
      ["leased", "running", "validating"].includes(String(row.state || "")),
  };
}

function streamAction(workstreamId, kind) {
  const id = encodeURIComponent(workstreamId);
  if (kind === "scope") {
    return {
      kind: "widen_and_resume",
      method: "POST",
      path: `/v1/workstreams/${id}/scope-decision`,
    };
  }
  if (kind === "review") {
    return {
      kind: "allow_fixup",
      method: "POST",
      path: `/v1/workstreams/${id}/allow-fixup`,
    };
  }
  if (kind === "merge") {
    return {
      kind: "merge",
      method: "POST",
      path: `/v1/workstreams/${id}/merged`,
    };
  }
  return {
    kind: "resume",
    method: "POST",
    path: `/v1/workstreams/${id}/resume`,
  };
}

function planItem(epic, proposedAt, asOfMs) {
  const since = isoOr(proposedAt, isoOr(epic.updatedAt, new Date(asOfMs).toISOString()));
  return {
    id: `plan:${epic.id}`,
    kind: "plan",
    epicId: epic.id,
    epicTitle: epic.title,
    title: epic.title,
    reason: FEED_REASONS.plan,
    code: FEED_REASONS.plan,
    summary: `Plan for "${epic.title || epic.id}" is waiting for approval.`,
    since,
    ageSeconds: ageSecondsOf(asOfMs, since),
    action: {
      kind: "approve_plan",
      method: "POST",
      path: `/v1/epics/${encodeURIComponent(epic.id)}/approve`,
    },
  };
}

function loginItem(worker, asOfMs) {
  const since = isoOr(
    worker.claudeLogin?.since,
    isoOr(worker.lastSeenAt, new Date(asOfMs).toISOString())
  );
  return {
    id: `login:${worker.id}`,
    kind: "login",
    workerId: worker.id,
    title: `Claude isn't logged in on ${worker.meta?.hostname || worker.id}`,
    summary: `Claude launches skip this worker until you log in again. ${worker.claudeLogin?.message || ""}`.trim(),
    reason: FEED_REASONS.claudeLogin,
    code: FEED_REASONS.claudeLogin,
    since,
    ageSeconds: ageSecondsOf(asOfMs, since),
    action: {
      kind: "open_claude_login",
      method: "POST",
      path: `/v1/workers/v2/${encodeURIComponent(worker.id)}/claude-login`,
    },
  };
}

/**
 * Everything waiting on the owner in this store's organization.
 * `asOf` is computed once so every row's age agrees with the envelope.
 */
export function listWaitingFeed(store, { asOf = now() } = {}) {
  const db = store.db;
  const orgId = store.orgId;
  const asOfMs = Date.parse(asOf);
  const items = [];

  for (const w of store.listWorkerHeartbeats()) {
    if (!w.claudeLogin?.needed) continue;
    items.push(loginItem(w, asOfMs));
  }

  for (const epic of store.listEpics()) {
    if (epic.state !== "awaiting_approval") continue;
    const proposal = db.prepare(
      `SELECT created_at FROM events
       WHERE org_id = ? AND epic_id = ? AND type = 'decision_proposed'
       ORDER BY sequence DESC LIMIT 1`
    ).get(orgId, epic.id);
    items.push(planItem(epic, proposal?.created_at, asOfMs));
  }

  const streams = db
    .prepare(
      `SELECT w.*, e.title AS epic_title
       FROM workstreams w JOIN epics e ON e.id = w.epic_id
       WHERE w.org_id = ? AND e.org_id = ?
         AND w.state IN (?, ?)
       ORDER BY w.updated_at ASC, w.id ASC`
    )
    .all(
      orgId,
      orgId,
      WorkstreamState.waiting_human,
      WorkstreamState.awaiting_merge
    );

  for (const ws of streams) {
    if (ws.state === WorkstreamState.awaiting_merge) {
      const review = db
        .prepare(
          `SELECT payload_json, created_at FROM events
           WHERE workstream_id = ? AND type = 'review_verdict'
             AND COALESCE(json_extract(payload_json, '$.accepted'), 0) = 1
           ORDER BY created_at DESC, sequence DESC LIMIT 1`
        )
        .get(ws.id);
      const payload = review ? parseJson(review.payload_json, {}) : {};
      const since = isoOr(review?.created_at, isoOr(ws.updated_at, asOf));
      items.push({
        id: `ws:${ws.id}`,
        kind: "merge",
        epicId: ws.epic_id,
        epicTitle: ws.epic_title,
        workstreamId: ws.id,
        key: ws.key,
        title: ws.title || ws.key,
        reason: FEED_REASONS.awaitingMerge,
        code: FEED_REASONS.awaitingMerge,
        summary:
          String(payload.summary || payload.reviewSummary || "").trim() ||
          `${ws.key} is approved and waiting for a human merge.`,
        prRef: ws.pr_ref || payload.prRef || null,
        branch: ws.branch || null,
        since,
        ageSeconds: ageSecondsOf(asOfMs, since),
        action: streamAction(ws.id, "merge"),
      });
      continue;
    }

    const parks = parkHistory(db, ws.id, 10);
    const last = parks[0];
    const p = last?.payload || {};
    const reviewPark = last?.type === "review_verdict";
    const scopeAsk = reviewPark ? Boolean(p.scopeGap) : p.code === "scope_gap";
    const kind = scopeAsk ? "scope" : reviewPark ? "review" : p.code === "paused" ? "paused" : "parked";
    const reason = scopeAsk
      ? FEED_REASONS.scope
      : reviewPark
        ? FEED_REASONS.review
        : p.code === "paused"
          ? FEED_REASONS.paused
          : p.code || "blocked";
    const since = isoOr(last?.created_at, isoOr(ws.updated_at, asOf));
    const summary =
      String((reviewPark ? p.reviewSummary || p.summary : p.summary) || "").trim() ||
      `${ws.key} is waiting on you (${reason}).`;
    const row = {
      id: `ws:${ws.id}`,
      kind,
      epicId: ws.epic_id,
      epicTitle: ws.epic_title,
      workstreamId: ws.id,
      key: ws.key,
      title: ws.title || ws.key,
      reason,
      code: reason,
      summary,
      since,
      ageSeconds: ageSecondsOf(asOfMs, since),
      action: streamAction(ws.id, kind),
    };
    if (scopeAsk) {
      const current = normalizeScope(parseJson(ws.scope_globs, []));
      const requested = reviewPark
        ? scopePathsFromReview(p)
        : Array.isArray(p.paths)
          ? p.paths
          : [];
      const asked = normalizeScope(requested).filter((g) => !scopeCovers(current, g));
      row.scope = {
        current,
        asked,
        heldBecause: autoScopeSkipReason(db, ws.id, last?.id),
        locks: asked.map((g) => lockHolder(db, orgId, ws.id, ws.epic_id, g)).filter(Boolean),
      };
    }
    let repeat = 0;
    for (const ev of parks) {
      if (parkCode(ev) !== (last ? parkCode(last) : reason)) break;
      repeat += 1;
    }
    if (repeat >= 2) row.repeat = { count: repeat, code: last ? parkCode(last) : reason };
    items.push(row);
  }

  return { items, count: items.length, asOf };
}
