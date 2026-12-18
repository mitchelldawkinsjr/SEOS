import { randomUUID } from "node:crypto";

const CANCELLED = "cancelled";
const WAITING_HUMAN = "waiting_human";
const RESTORE_ACTION = "workstream.restore";
const RESTORE_EVENT = "restored";

function now() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function normalizeActor(actor) {
  if (actor === undefined || actor === null) return "owner";
  if (typeof actor !== "string") {
    throw httpError(403, "only the owner can restore a cancelled stream", "E08");
  }
  const trimmed = actor.trim();
  return trimmed || "owner";
}

function isAgentActor(actor) {
  const a = String(actor || "").trim().toLowerCase();
  return a.startsWith("agent") || a.includes("agent:");
}

function stewardActors() {
  return new Set(
    String(process.env.SEOS_V2_STEWARD_ACTORS || "")
      .split(",")
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean)
  );
}

function assertOwnerActor(actor) {
  const normalized = String(actor || "").trim().toLowerCase();
  if (!normalized || isAgentActor(normalized) || stewardActors().has(normalized)) {
    throw httpError(403, "only the owner can restore a cancelled stream", "E08");
  }
}

function serializeWorkstream(db, w) {
  const base = {
    id: w.id,
    epicId: w.epic_id,
    key: w.key,
    title: w.title,
    role: w.role,
    state: w.state,
    status: w.state,
    agentId: w.agent_id,
    scopeGlobs: parseJson(w.scope_globs, []),
    baseSha: w.base_sha,
    branch: w.branch,
    prRef: w.pr_ref,
    githubIssueRef: w.github_issue_ref || null,
    githubIssueUrl: w.github_issue_url || null,
    fenceToken: w.fence_token,
    version: w.version,
    createdAt: w.created_at,
    updatedAt: w.updated_at,
  };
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
  const cp = checkpoint ? parseJson(checkpoint.payload_json, {}) : null;
  return {
    ...base,
    lease: lease
      ? {
          id: lease.id,
          holder: lease.holder,
          expiresAt: lease.expires_at,
          fenceToken: lease.fence_token,
        }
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
      ? {
          id: session.id,
          sessionRef: session.session_ref,
          agentId: session.agent_id,
          status: session.status,
        }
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
 * Restore a cancelled workstream to waiting_human as the owner.
 * Writes one timeline event and one audit row in the same transaction.
 * Refuses agents/stewards with E08, requires a non-empty reason, scopes the
 * lookup to the caller's org, and refuses any state other than cancelled.
 */
export function restoreWorkstream(
  db,
  { orgId, workstreamId, actor = "owner", reason, clock = now, idFactory = newId } = {}
) {
  if (!db || typeof db.prepare !== "function") {
    throw httpError(500, "restore requires a database handle");
  }
  if (!orgId) {
    throw httpError(500, "restore requires an organization id");
  }
  const who = normalizeActor(actor);
  assertOwnerActor(who);
  if (typeof reason !== "string" || reason.trim() === "") {
    throw httpError(400, "reason is required to restore a cancelled stream");
  }
  if (typeof workstreamId !== "string" || workstreamId.trim() === "") {
    throw httpError(400, "workstreamId is required");
  }
  const why = reason.trim();
  const id = workstreamId.trim();

  const run = db.transaction(() => {
    const ws = db
      .prepare("SELECT * FROM workstreams WHERE id = ? AND org_id = ?")
      .get(id, orgId);
    if (!ws) throw httpError(404, "workstream not found");
    if (ws.state !== CANCELLED) {
      throw httpError(409, `cannot restore from ${ws.state}; only cancelled streams can be restored`);
    }
    const ts = clock();
    const update = db
      .prepare(
        `UPDATE workstreams SET state = ?, updated_at = ?
         WHERE id = ? AND org_id = ? AND state = ?`
      )
      .run(WAITING_HUMAN, ts, ws.id, orgId, CANCELLED);
    if (update.changes !== 1) {
      throw httpError(409, "workstream is no longer cancelled");
    }
    db.prepare("DELETE FROM leases WHERE workstream_id = ?").run(ws.id);
    db.prepare("DELETE FROM scope_locks WHERE workstream_id = ?").run(ws.id);
    const seqRow = db
      .prepare("SELECT COALESCE(MAX(sequence), 0) AS m FROM events WHERE epic_id = ?")
      .get(ws.epic_id);
    const sequence = Number(seqRow?.m || 0) + 1;
    db.prepare(
      `INSERT INTO events(id, org_id, epic_id, workstream_id, sequence, type, visibility, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      idFactory("evt"),
      orgId,
      ws.epic_id,
      ws.id,
      sequence,
      RESTORE_EVENT,
      "epic",
      JSON.stringify({
        summary: `Restored by ${who}: ${why}`,
        actor: who,
        reason: why,
        previousState: CANCELLED,
        state: WAITING_HUMAN,
      }),
      ts
    );
    db.prepare(
      `INSERT INTO audit_log(id, org_id, actor, action, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      idFactory("aud"),
      orgId,
      who,
      RESTORE_ACTION,
      JSON.stringify({
        workstreamId: ws.id,
        epicId: ws.epic_id,
        key: ws.key,
        previousState: CANCELLED,
        state: WAITING_HUMAN,
        reason: why,
      }),
      ts
    );
    const row = db
      .prepare("SELECT * FROM workstreams WHERE id = ? AND org_id = ?")
      .get(ws.id, orgId);
    return { workstream: serializeWorkstream(db, row) };
  });
  return typeof run.immediate === "function" ? run.immediate() : run();
}

/**
 * Adapter for the control-plane router/store: call from POST
 * /v1/workstreams/:id/restore with the V2 store. Returns { workstream }.
 */
export function restoreWorkstreamForStore(store, workstreamId, body = {}) {
  const result = restoreWorkstream(store?.db, {
    orgId: store?.orgId,
    workstreamId,
    actor: body?.actor,
    reason: body?.reason,
  });
  if (typeof store?.getWorkstream === "function") {
    const id = typeof workstreamId === "string" ? workstreamId.trim() : workstreamId;
    const detailed = store.getWorkstream(id);
    if (detailed) result.workstream = detailed;
  }
  return result;
}
