/**
 * WS1 — owner scope decisions and file sharing behind the scope-gap card.
 *
 * `scopeDecision` is the card's single "Widen and resume" action: it adds the
 * requested paths (add-only), validates the globs, refuses a path locked by
 * another stream without partial changes, then either resumes a scope-gap park
 * or grants the fix round for a scope-gap review. The successful decision is
 * written to `audit_log` with the actor, reason, stream and added paths in the
 * same transaction as the widening and resume.
 *
 * `transferScope` shares a path held by another stream once that holder is not
 * running (paused streams keep their lock until they hand it over), updates
 * both streams' scopes in one transaction, and audits the share.
 *
 * Both entry points are owner-only (agents and stewards get 403/E08) and
 * organization-scoped (#404 for another tenant's id).
 */
import { newId, WorkstreamState } from "@seos/execution-contracts";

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

function isSafeScopeGlob(glob) {
  const g = String(glob || "").trim();
  if (!g || g.length > 200) return false;
  if (g.startsWith("/") || g.startsWith("~") || /^[a-z]:/i.test(g) || g.includes("\\")) return false;
  if (g.split("/").some((part) => part === ".." || part === ".")) return false;
  if (/^[*/]+$/.test(g)) return false;
  return true;
}

function isAgentActor(actor = "") {
  const a = String(actor || "").toLowerCase();
  return a.startsWith("agent") || a.includes("agent:");
}

function stewardActors() {
  return String(process.env.SEOS_V2_STEWARD_ACTORS || "")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter((a) => a && isAgentActor(a));
}

function isStewardActor(actor = "") {
  const a = String(actor || "").trim().toLowerCase();
  return Boolean(a) && stewardActors().includes(a);
}

function assertOwnerOnly(actor, what) {
  if (isAgentActor(actor) || isStewardActor(actor)) {
    throw Object.assign(new Error(`only the owner can ${what}`), {
      status: 403,
      code: "E08",
    });
  }
}

function fail(status, message, code) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

function runTransaction(db, fn) {
  const tx = db.transaction(fn);
  if (db.inTransaction) return tx();
  return typeof tx.immediate === "function" ? tx.immediate() : tx();
}

function appendEvent(db, { orgId, epicId, workstreamId, type, payload }) {
  const seq = db
    .prepare("SELECT COALESCE(MAX(sequence), 0) AS m FROM events WHERE epic_id = ?")
    .get(epicId);
  const id = newId("evt");
  const ts = now();
  db.prepare(
    `INSERT INTO events(id, org_id, epic_id, workstream_id, sequence, type, visibility, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    orgId,
    epicId,
    workstreamId || null,
    Number(seq.m) + 1,
    type,
    "epic",
    JSON.stringify(payload || {}),
    ts
  );
  return { id, sequence: Number(seq.m) + 1 };
}

function insertAudit(db, { orgId, actor, action, details }) {
  db.prepare(
    `INSERT INTO audit_log(id, org_id, actor, action, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    newId("aud"),
    orgId,
    actor,
    action,
    JSON.stringify(details),
    now()
  );
}

function latestParkEvent(db, workstreamId) {
  const row = db
    .prepare(
      `SELECT id, type, payload_json FROM events WHERE workstream_id = ?
         AND (type = 'blocker'
              OR (type = 'review_verdict' AND json_extract(payload_json, '$.repairDisposition') = 'owner_action_required'))
       ORDER BY created_at DESC, sequence DESC LIMIT 1`
    )
    .get(workstreamId);
  return row
    ? { id: row.id, type: row.type, payload: parseJson(row.payload_json, {}) }
    : null;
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

/**
 * Apply the owner's scope-decision from a scope-gap card. All changes and the
 * audit row commit or roll back together; refused decisions leave no trace.
 */
export function applyScopeDecision(
  store,
  workstreamId,
  { globs = [], actor = "owner", reason = null } = {}
) {
  assertOwnerOnly(actor, "decide a scope request");
  const db = store.db;
  const orgId = store.orgId;
  const id = String(workstreamId || "");

  return runTransaction(db, () => {
    const ws = db
      .prepare("SELECT * FROM workstreams WHERE id = ? AND org_id = ?")
      .get(id, orgId);
    if (!ws) throw fail(404, "not found");
    if (ws.state !== WorkstreamState.waiting_human) {
      throw fail(409, `${ws.key} is not waiting on you (state ${ws.state})`);
    }

    const park = latestParkEvent(db, ws.id);
    const reviewPark = park?.type === "review_verdict";
    const isScopePark = Boolean(
      park && (reviewPark ? park.payload?.scopeGap : park.payload?.code === "scope_gap")
    );
    if (!isScopePark) {
      throw fail(409, `${ws.key} is not waiting on a scope decision`);
    }

    const requested = normalizeScope(Array.isArray(globs) ? globs : [globs]);
    if (!requested.length) throw fail(400, "globs required");
    for (const g of requested) {
      if (!isSafeScopeGlob(g)) throw fail(400, `invalid scope glob: ${g}`);
    }

    const why =
      typeof reason === "string" && reason.trim()
        ? reason.trim()
        : "owner approved the scope change";

    const { added } = store.widenScope(ws.id, {
      globs: requested,
      actor,
      reason: why,
    });

    if (reviewPark) {
      store.allowFixup(ws.id, { actor, reason: why });
    } else {
      store.resumeWorkstream(ws.id, { actor, reason: why });
    }

    const updated = store.getWorkstream(ws.id);
    insertAudit(db, {
      orgId,
      actor,
      action: "workstream.scope_decision",
      details: {
        workstreamId: ws.id,
        epicId: ws.epic_id,
        key: ws.key,
        reason: why,
        requested,
        added,
        previousState: ws.state,
        state: updated?.state || null,
        review: reviewPark,
      },
    });

    return { workstream: updated, added };
  });
}

/**
 * Share `glob` from the stream holding it with `workstreamId`. Refused with
 * 409/E03 while the holder is running (a stale card is re-checked here), and
 * with 404 unless both streams belong to this store's organization.
 */
export function transferScope(
  store,
  workstreamId,
  { glob, actor = "owner", reason = null } = {}
) {
  assertOwnerOnly(actor, "move a scope path");
  const db = store.db;
  const orgId = store.orgId;
  const id = String(workstreamId || "");

  return runTransaction(db, () => {
    const ws = db
      .prepare("SELECT * FROM workstreams WHERE id = ? AND org_id = ?")
      .get(id, orgId);
    if (!ws) throw fail(404, "not found");

    const [g] = normalizeScope([glob]);
    if (!g) throw fail(400, "glob required");
    if (!isSafeScopeGlob(g)) throw fail(400, `invalid scope glob: ${g}`);

    const holder = lockHolder(db, orgId, ws.id, ws.epic_id, g);
    if (!holder) throw fail(409, `no other stream holds ${g}`);
    if (holder.running) {
      throw fail(
        409,
        `${holder.key} is running and holds ${g}; wait for it or depend on it`,
        "E03"
      );
    }

    const from = db
      .prepare("SELECT * FROM workstreams WHERE id = ? AND org_id = ?")
      .get(holder.workstreamId, orgId);
    if (!from) throw fail(409, `holder of ${g} is not available`);

    db.prepare(
      "DELETE FROM scope_locks WHERE workstream_id = ? AND resource_key = ? AND org_id = ?"
    ).run(from.id, g, orgId);

    const left = normalizeScope(parseJson(from.scope_globs, [])).filter((x) => x !== g);
    db.prepare("UPDATE workstreams SET scope_globs = ?, updated_at = ? WHERE id = ?").run(
      JSON.stringify(left),
      now(),
      from.id
    );

    const shareText =
      typeof reason === "string" && reason.trim()
        ? reason.trim()
        : `moved from ${from.key}`;
    appendEvent(db, {
      orgId,
      epicId: from.epic_id,
      workstreamId: from.id,
      type: "progress",
      payload: {
        summary: `${from.key}: ${actor} moved ${g} to ${ws.key}${reason ? ` (${String(reason).slice(0, 300)})` : ""}`,
        code: "scope_transferred_out",
        actor,
        glob: g,
        to: ws.id,
        scopeGlobs: left,
      },
    });

    const { added } = store.widenScope(ws.id, {
      globs: [g],
      actor,
      reason: shareText,
    });

    insertAudit(db, {
      orgId,
      actor,
      action: "workstream.scope_share",
      details: {
        workstreamId: ws.id,
        epicId: ws.epic_id,
        key: ws.key,
        fromWorkstreamId: from.id,
        fromKey: from.key,
        glob: g,
        reason: shareText,
        added,
      },
    });

    return {
      workstream: store.getWorkstream(ws.id),
      from: store.getWorkstream(from.id),
      added,
    };
  });
}
