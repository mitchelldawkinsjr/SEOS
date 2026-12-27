/**
 * WS1 — pause a stream and revoke its running launch.
 *
 * A pause is an owner-only state transition to waiting_human that:
 *   - deletes any local lease and parks active attempts,
 *   - fails held/queued remote launches so the next launch heartbeat says
 *     launchHeld=false and a late completion is ignored as a duplicate,
 *   - writes a blocker event with code "paused", actor and reason.
 *
 * Wiring: call installPauseSupport(store) once on the v2 store returned by
 * createV2Store (or in createV2Router right after it is created). Every route
 * that already calls store.pauseWorkstream then gets these semantics, and
 * store.claimWorkstream adopts the scope locks a paused stream kept.
 */
import { AttemptState, WorkstreamState, newId } from "@seos/execution-contracts";
import { withTransaction } from "../v2/db.mjs";

const PAUSABLE_STATES = new Set([
  WorkstreamState.ready,
  WorkstreamState.queued,
  WorkstreamState.leased,
  WorkstreamState.running,
  WorkstreamState.validating,
  WorkstreamState.review,
]);

const INSTALLED = new WeakSet();

function now() {
  return new Date().toISOString();
}

function isAgentActor(actor = "") {
  const a = String(actor || "").toLowerCase();
  return a.startsWith("agent") || a.includes("agent:");
}

function reasonText(reason) {
  const text = reason == null ? "" : String(reason).trim();
  return text || "paused by operator";
}

/**
 * Owner-only pause: stop holding remote launches for the stream and leave it
 * waiting_human with a paused timeline event carrying actor and reason.
 */
export function pauseWorkstream(
  store,
  workstreamId,
  { actor = "owner", reason = "paused by operator" } = {}
) {
  const db = store?.db;
  if (!db) throw new TypeError("pauseWorkstream requires a v2 store with an open db");
  const id = String(workstreamId || "");
  return withTransaction(db, () => {
    const orgId = store.orgId;
    const ws = orgId
      ? db
          .prepare("SELECT * FROM workstreams WHERE id = ? AND org_id = ?")
          .get(id, orgId)
      : db.prepare("SELECT * FROM workstreams WHERE id = ?").get(id);
    if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
    if (isAgentActor(actor)) {
      throw Object.assign(new Error("unauthorized pause"), {
        status: 403,
        code: "E08",
      });
    }
    if (!PAUSABLE_STATES.has(ws.state)) {
      throw Object.assign(new Error(`cannot pause from ${ws.state}`), {
        status: 409,
      });
    }

    const ts = now();
    const summary = reasonText(reason);
    db.prepare("DELETE FROM leases WHERE workstream_id = ?").run(ws.id);
    db.prepare(
      `UPDATE attempts SET state = ?, updated_at = ?
       WHERE workstream_id = ? AND state NOT IN (?, ?)`
    ).run(
      AttemptState.parked,
      ts,
      ws.id,
      AttemptState.terminal,
      AttemptState.lost
    );

    // The worker learns about the pause on its next launch heartbeat: the
    // launch is no longer claimed, so launchHeld comes back false.
    const activeLaunches = db
      .prepare(
        `SELECT id, claimed_by FROM remote_launches
         WHERE workstream_id = ? AND state IN ('queued', 'claimed')`
      )
      .all(ws.id);
    if (activeLaunches.length) {
      db.prepare(
        `UPDATE remote_launches SET state = 'failed', result_json = ?, updated_at = ?
         WHERE workstream_id = ? AND state IN ('queued', 'claimed')`
      ).run(
        JSON.stringify({
          ok: false,
          code: "paused",
          message: summary,
          actor,
          pausedAt: ts,
        }),
        ts,
        ws.id
      );
    }

    db.prepare(
      `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`
    ).run(WorkstreamState.waiting_human, ts, ws.id);

    const seq = db
      .prepare(
        "SELECT COALESCE(MAX(sequence), 0) AS m FROM events WHERE epic_id = ?"
      )
      .get(ws.epic_id);
    const payload = {
      summary,
      code: "paused",
      actor,
      ...(activeLaunches.length
        ? { releasedLaunchIds: activeLaunches.map((row) => row.id) }
        : {}),
    };
    db.prepare(
      `INSERT INTO events(id, org_id, epic_id, workstream_id, sequence, type, visibility, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      newId("evt"),
      ws.org_id,
      ws.epic_id,
      ws.id,
      Number(seq.m) + 1,
      "blocker",
      "epic",
      JSON.stringify(payload),
      ts
    );

    return { workstream: store.getWorkstream(ws.id) };
  });
}

/**
 * A paused stream keeps its scope locks while a human reviews. When it is
 * resumed and claimed again, the normal claim path must re-acquire those same
 * locks instead of hitting the unique (org, repo, scope) constraint. Run inside
 * one transaction so a failed claim rolls the retained locks back.
 */
function claimWithRetainedLocks(store, originalClaim, workstreamId, options = {}) {
  const db = store.db;
  return withTransaction(db, () => {
    const orgId = store.orgId;
    const id = String(workstreamId || "");
    const ws = orgId
      ? db
          .prepare("SELECT id FROM workstreams WHERE id = ? AND org_id = ?")
          .get(id, orgId)
      : db.prepare("SELECT id FROM workstreams WHERE id = ?").get(id);
    if (ws) {
      db.prepare("DELETE FROM scope_locks WHERE workstream_id = ?").run(ws.id);
    }
    return originalClaim.call(store, workstreamId, options);
  });
}

/** Patch a v2 store so store.pauseWorkstream uses the WS1 implementation. */
export function installPauseSupport(store) {
  if (!store || typeof store !== "object") {
    throw new TypeError("installPauseSupport requires a v2 store");
  }
  if (INSTALLED.has(store)) return store;
  INSTALLED.add(store);
  store.pauseWorkstream = function pauseWithRelease(
    workstreamId,
    options = {}
  ) {
    return pauseWorkstream(this, workstreamId, options);
  };
  if (typeof store.claimWorkstream === "function") {
    const originalClaim = store.claimWorkstream;
    store.claimWorkstream = function claimResumedStream(
      workstreamId,
      options = {}
    ) {
      return claimWithRetainedLocks(
        this,
        originalClaim,
        workstreamId,
        options
      );
    };
  }
  return store;
}
