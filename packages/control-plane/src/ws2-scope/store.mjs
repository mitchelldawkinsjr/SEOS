/**
 * WS2 — Scope-gap card: Widen and resume (P0).
 *
 * A scope gap shows up in the owner's waiting feed (`GET /v1/needs-you`) as a
 * card listing the paths the stream asked for (excluding paths its current
 * scope already covers), with one "Widen and resume" action pointing at
 * `POST /v1/workstreams/:id/scope-decision`.
 *
 * When another stream in the same repo holds a requested path, the card names
 * that stream (and whether it is running) so the refusal is visible rather than
 * silent. The owner can share the file with the requester via
 * `POST /v1/workstreams/:id/scope/transfer` once the holder is not running, then
 * widen and resume.
 *
 * Every successful widening/share is written to `audit_log` with the owner's
 * reason inside the same transaction as the state change.
 *
 * Wiring: call `installScopeCardSupport(store)` once on the v2 store returned
 * by `createV2Store` (or in `createV2Router` after the store is created and
 * after any other feed decorator). It is idempotent, wraps the existing
 * `listNeedsYou` so other feed items (plans, login warnings, WS1 kinds) are
 * preserved, and overrides `scopeDecision` / `transferScope`.
 */
import { WorkstreamState, newId } from "@seos/execution-contracts";
import { scopePathsFromReview } from "../v2/store.mjs";
import { withTransaction } from "../v2/db.mjs";

const INSTALLED = new WeakSet();
const RUNNING_STATES = new Set([
  WorkstreamState.leased,
  WorkstreamState.running,
  WorkstreamState.validating,
]);

function now() {
  return new Date().toISOString();
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function normalizeScope(globs) {
  const list = Array.isArray(globs) ? globs : globs == null ? [] : [globs];
  return [...new Set(list.map((g) => (g == null ? "" : String(g)).trim()).filter(Boolean))];
}

/** Add-only scope coverage: exact match, or a `dir/**` glob prefix. */
function scopeCovers(scope, glob) {
  return scope.some(
    (s) => s === glob || (s.endsWith("/**") && glob.startsWith(s.slice(0, -2)))
  );
}

/** Repo-relative globs only: no absolute paths, parent segments or bare wildcards. */
function isSafeScopeGlob(glob) {
  const g = String(glob || "").trim();
  if (!g || g.length > 200) return false;
  if (g.startsWith("/") || g.startsWith("~") || /^[a-z]:/i.test(g) || g.includes("\\")) return false;
  if (g.split("/").some((part) => part === ".." || part === ".")) return false;
  if (/^[*/]+$/.test(g)) return false;
  return true;
}

function isAgentActor(actor = "") {
  const a = String(actor ?? "").toLowerCase();
  return a.startsWith("agent") || a.includes("agent:");
}

function stewardActors() {
  return String(process.env.SEOS_V2_STEWARD_ACTORS || "")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter((a) => a && isAgentActor(a));
}

function isStewardActor(actor = "") {
  const a = String(actor ?? "").trim().toLowerCase();
  return Boolean(a) && stewardActors().includes(a);
}

function assertOwnerOnly(actor, message) {
  if (isAgentActor(actor) || isStewardActor(actor)) {
    throw Object.assign(new Error(message), { status: 403, code: "E08" });
  }
}

function errorWith(status, message, code) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

function cleanReason(reason) {
  if (reason == null) return "";
  return String(reason).trim();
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

function parkCode(ev) {
  if (ev.type === "review_verdict") return ev.payload?.scopeGap ? "scope_gap" : "review_rejected";
  return ev.payload?.code || "blocker";
}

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

function latestPark(db, workstreamId) {
  return parkHistory(db, workstreamId, 1)[0] || null;
}

function latestApprovedReview(db, workstreamId) {
  const row = db
    .prepare(
      `SELECT payload_json, created_at FROM events WHERE workstream_id = ? AND type = 'review_verdict'
         AND json_extract(payload_json, '$.accepted') = 1
       ORDER BY created_at DESC, sequence DESC LIMIT 1`
    )
    .get(workstreamId);
  return row
    ? { payload: parseJson(row.payload_json, {}), createdAt: row.created_at }
    : null;
}

function serializeLock(r) {
  return {
    glob: r.resource_key,
    workstreamId: r.id,
    key: r.key,
    state: r.state,
    epicId: r.epic_id,
    running: Boolean(r.leased) || RUNNING_STATES.has(r.state),
  };
}

/** The other stream in the same org + repo holding `glob`, or null. */
function lockHolderFor(store, workstreamId, glob) {
  const row = store.db
    .prepare(
      `SELECT l.resource_key, w.id, w.key, w.state, w.epic_id,
              EXISTS(SELECT 1 FROM leases WHERE workstream_id = w.id) AS leased
       FROM scope_locks l
       JOIN workstreams w ON w.id = l.workstream_id
       JOIN epics e ON e.id = w.epic_id
       WHERE l.resource_key = ? AND l.workstream_id <> ?
         AND l.org_id = ? AND e.org_id = ?
         AND l.repo_id = (
           SELECT e2.repo_id FROM workstreams x JOIN epics e2 ON e2.id = x.epic_id
           WHERE x.id = ? AND x.org_id = ?
         )
       ORDER BY w.key LIMIT 1`
    )
    .get(glob, workstreamId, store.orgId, store.orgId, workstreamId, store.orgId);
  return row ? serializeLock(row) : null;
}

function actionFor(kind, workstreamId, epicId = null) {
  const wsPath = (suffix) => `/v1/workstreams/${encodeURIComponent(workstreamId)}/${suffix}`;
  if (kind === "scope") {
    return {
      kind: "widen_and_resume",
      method: "POST",
      path: wsPath("scope-decision"),
      label: "Widen and resume",
    };
  }
  if (kind === "plan") {
    return {
      kind: "approve_plan",
      method: "POST",
      path: `/v1/epics/${encodeURIComponent(epicId || "")}/approve`,
      label: "Approve plan",
    };
  }
  if (kind === "review") {
    return {
      kind: "allow_fixup",
      method: "POST",
      path: wsPath("allow-fixup"),
      label: "Allow fixup",
    };
  }
  if (kind === "merge") {
    return {
      kind: "merge",
      method: "POST",
      path: wsPath("merged"),
      label: "Merge",
    };
  }
  if (workstreamId) {
    return {
      kind: "resume",
      method: "POST",
      path: wsPath("resume"),
      label: "Resume",
    };
  }
  return { kind: "resolve", method: "POST", label: "Resolve" };
}

function secondPrecision(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(Math.floor(ms / 1000) * 1000).toISOString();
}

function finalizeItem(item, asOf) {
  const sinceMs = Date.parse(item.since);
  item.since = Number.isFinite(sinceMs) ? secondPrecision(item.since) : asOf;
  const anchored = Date.parse(item.since);
  const asOfMs = Date.parse(asOf);
  item.ageSeconds =
    Number.isFinite(anchored) && Number.isFinite(asOfMs)
      ? Math.max(0, Math.floor((asOfMs - anchored) / 1000))
      : 0;
  if (!item.reason) item.reason = item.code || item.kind || "blocker";
  if (!item.code) item.code = item.reason;
  if (!item.summary || !String(item.summary).trim()) {
    item.summary = item.title || item.key || item.kind || "Waiting on the owner";
  }
  if (!item.action) item.action = actionFor(item.kind, item.workstreamId, item.epicId);
  return item;
}

function buildWorkstreamItem(store, ws, asOf) {
  const db = store.db;
  const base = {
    id: `ws:${ws.id}`,
    epicId: ws.epic_id,
    epicTitle: ws.epic_title,
    workstreamId: ws.id,
    key: ws.key,
    title: ws.title || ws.key,
  };

  if (ws.state === WorkstreamState.awaiting_merge) {
    const approved = latestApprovedReview(db, ws.id);
    const ap = approved?.payload || {};
    return finalizeItem(
      {
        ...base,
        kind: "merge",
        reason: "awaiting_merge",
        code: "awaiting_merge",
        summary: String(
          ap.summary || `${ws.key} review approved — awaiting human merge`
        ).slice(0, 600),
        since: approved?.createdAt || ws.updated_at,
        action: actionFor("merge", ws.id),
      },
      asOf
    );
  }

  const parks = parkHistory(db, ws.id, 10);
  const last = parks[0] || null;
  const p = last?.payload || {};
  const reviewPark = last?.type === "review_verdict";
  const scopeAsk = reviewPark ? Boolean(p.scopeGap) : p.code === "scope_gap";
  const kind = scopeAsk
    ? "scope"
    : reviewPark
      ? "review"
      : p.code === "paused"
        ? "paused"
        : "parked";
  const reason = scopeAsk
    ? "scope_gap"
    : reviewPark
      ? "review_rejected"
      : p.code || "blocker";
  const summaryRaw = reviewPark ? p.reviewSummary || p.summary : p.summary;
  const summary = String(
    summaryRaw || `${ws.key}: waiting for the owner`
  ).slice(0, 600);

  const item = {
    ...base,
    kind,
    reason,
    code: reason,
    summary,
    since: last?.createdAt || ws.updated_at,
    action: actionFor(kind, ws.id),
  };

  if (scopeAsk) {
    const current = normalizeScope(parseJson(ws.scope_globs, []));
    const rawAsked = reviewPark
      ? scopePathsFromReview(p)
      : Array.isArray(p.paths)
        ? p.paths
        : [];
    const asked = normalizeScope(rawAsked).filter((g) => !scopeCovers(current, g));
    const locks = [];
    for (const g of asked) {
      const holder = lockHolderFor(store, ws.id, g);
      if (holder) locks.push(holder);
    }
    item.scope = {
      current,
      asked,
      heldBecause: autoScopeSkipReason(db, ws.id, last?.id),
      locks,
    };
  }

  let repeat = 0;
  for (const ev of parks) {
    if (parkCode(ev) !== reason) break;
    repeat += 1;
  }
  if (repeat >= 2) item.repeat = { count: repeat, code: reason };
  return finalizeItem(item, asOf);
}

function getWorkstreamRow(store, workstreamId) {
  return store.db
    .prepare(
      `SELECT w.*, e.title AS epic_title FROM workstreams w
       JOIN epics e ON e.id = w.epic_id
       WHERE w.id = ? AND w.org_id = ? AND e.org_id = ?`
    )
    .get(workstreamId, store.orgId, store.orgId);
}

function buildNeedsYouFeed(store, previousListNeedsYou) {
  const db = store.db;
  const previous =
    typeof previousListNeedsYou === "function"
      ? previousListNeedsYou.call(store)
      : null;
  const asOf =
    previous?.asOf && Number.isFinite(Date.parse(previous.asOf))
      ? previous.asOf
      : now();

  const items = [];
  const ids = new Set();
  const seenWorkstreams = new Set();
  const seenPlans = new Set();
  const add = (item) => {
    if (!item || !item.id || ids.has(item.id)) return;
    ids.add(item.id);
    items.push(item);
  };

  for (const raw of Array.isArray(previous?.items) ? previous.items : []) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.kind === "login") {
      add(
        finalizeItem(
          {
            ...raw,
            reason: raw.reason || "claude_login",
            code: raw.code || raw.reason || "claude_login",
            action:
              raw.action ||
              (raw.workerId
                ? {
                    kind: "clear_claude_login",
                    method: "POST",
                    path: `/v1/workers/${encodeURIComponent(raw.workerId)}/claude-login/clear`,
                    label: "Clear login warning",
                  }
                : undefined),
          },
          asOf
        )
      );
      continue;
    }
    if (raw.workstreamId) {
      if (seenWorkstreams.has(raw.workstreamId)) continue;
      const ws = getWorkstreamRow(store, raw.workstreamId);
      if (!ws) continue; // never leak a row from another tenant
      seenWorkstreams.add(ws.id);
      add(buildWorkstreamItem(store, ws, asOf));
      continue;
    }
    if (raw.kind === "plan" && raw.epicId) {
      if (seenPlans.has(raw.epicId)) continue;
      seenPlans.add(raw.epicId);
      add(
        finalizeItem(
          {
            ...raw,
            reason: raw.reason || "plan_approval",
            code: raw.code || raw.reason || "plan_approval",
            summary:
              raw.summary ||
              `Plan for "${raw.epicTitle || raw.title || raw.epicId}" awaits owner approval.`,
            action: raw.action || actionFor("plan", null, raw.epicId),
          },
          asOf
        )
      );
      continue;
    }
    add(finalizeItem({ ...raw }, asOf));
  }

  // Supplement waiting_human streams if the wrapped feed omitted any.
  const waiting = db
    .prepare(
      `SELECT w.*, e.title AS epic_title FROM workstreams w JOIN epics e ON e.id = w.epic_id
       WHERE w.state = ? AND w.org_id = ? AND e.org_id = ? ORDER BY w.updated_at ASC`
    )
    .all(WorkstreamState.waiting_human, store.orgId, store.orgId);
  for (const ws of waiting) {
    if (seenWorkstreams.has(ws.id)) continue;
    seenWorkstreams.add(ws.id);
    add(buildWorkstreamItem(store, ws, asOf));
  }

  // Streams approved and awaiting the owner's merge.
  const merging = db
    .prepare(
      `SELECT w.*, e.title AS epic_title FROM workstreams w JOIN epics e ON e.id = w.epic_id
       WHERE w.state = ? AND w.org_id = ? AND e.org_id = ? ORDER BY w.updated_at ASC`
    )
    .all(WorkstreamState.awaiting_merge, store.orgId, store.orgId);
  for (const ws of merging) {
    if (seenWorkstreams.has(ws.id)) continue;
    seenWorkstreams.add(ws.id);
    add(buildWorkstreamItem(store, ws, asOf));
  }

  // Proposed plans waiting for approval, if the wrapped feed omitted any.
  for (const epic of store.listEpics().filter((e) => e.state === "awaiting_approval")) {
    if (seenPlans.has(epic.id)) continue;
    seenPlans.add(epic.id);
    add(
      finalizeItem(
        {
          id: `plan:${epic.id}`,
          kind: "plan",
          epicId: epic.id,
          epicTitle: epic.title,
          title: epic.title,
          reason: "plan_approval",
          code: "plan_approval",
          summary: `Plan for "${epic.title || epic.id}" awaits owner approval.`,
          since: epic.updatedAt,
          action: actionFor("plan", null, epic.id),
        },
        asOf
      )
    );
  }

  return { items, count: items.length, asOf };
}

function insertAudit(db, orgId, actor, action, details) {
  db.prepare(
    `INSERT INTO audit_log(id, org_id, actor, action, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(newId("aud"), orgId, actor, action, JSON.stringify(details), now());
}

function appendProgressEvent(db, { orgId, epicId, workstreamId, payload }) {
  const seq = db
    .prepare("SELECT COALESCE(MAX(sequence), 0) AS m FROM events WHERE epic_id = ?")
    .get(epicId);
  db.prepare(
    `INSERT INTO events(id, org_id, epic_id, workstream_id, sequence, type, visibility, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    newId("evt"),
    orgId,
    epicId,
    workstreamId,
    Number(seq.m) + 1,
    "progress",
    "epic",
    JSON.stringify(payload),
    now()
  );
}

function scopeDecision(store, workstreamId, options = {}) {
  const {
    globs = [],
    actor = "owner",
    reason = null,
  } = options && typeof options === "object" ? options : {};
  assertOwnerOnly(actor, "only the owner can decide a scope request");
  const db = store.db;
  if (!db) throw new TypeError("scopeDecision requires a v2 store with an open db");
  const orgId = store.orgId;
  const id = String(workstreamId || "");

  return withTransaction(db, () => {
    const ws = db
      .prepare("SELECT * FROM workstreams WHERE id = ? AND org_id = ?")
      .get(id, orgId);
    if (!ws) throw errorWith(404, "workstream not found");
    if (ws.state !== WorkstreamState.waiting_human) {
      throw errorWith(
        409,
        `${ws.key} is not waiting on you (state ${ws.state})`
      );
    }

    const requested = normalizeScope(globs);
    if (!requested.length) throw errorWith(400, "globs required");
    for (const g of requested) {
      if (!isSafeScopeGlob(g)) throw errorWith(400, `invalid scope glob: ${g}`);
    }

    const why = cleanReason(reason) || "owner approved the scope change";
    const auditActor = String(actor ?? "").trim() || "owner";
    const previousScope = normalizeScope(parseJson(ws.scope_globs, []));
    // Refuse before any write if a requested path is held by another stream,
    // naming that stream so the owner can share the file with it first.
    for (const g of requested) {
      if (previousScope.includes(g)) continue;
      const holder = lockHolderFor(store, ws.id, g);
      if (holder) {
        throw errorWith(
          409,
          `${holder.key} ${holder.running ? "is running and " : ""}holds ${g}; share it with ${ws.key} once ${holder.key} is not running`,
          "E03"
        );
      }
    }
    const park = latestPark(db, ws.id);
    const reviewPark = park?.type === "review_verdict";

    // widenScope + resume/allowFixup run inside this outer transaction: a held
    // path or a failed audit insert rolls everything back.
    const { added } = store.widenScope(ws.id, {
      globs: requested,
      actor,
      reason: why,
    });
    if (reviewPark) store.allowFixup(ws.id, { actor, reason: why });
    else store.resumeWorkstream(ws.id, { actor, reason: why });

    const after = db
      .prepare("SELECT scope_globs FROM workstreams WHERE id = ?")
      .get(ws.id);
    const nextScope = normalizeScope(parseJson(after?.scope_globs, []));
    insertAudit(db, orgId, auditActor, "workstream.scope_widen", {
      workstreamId: ws.id,
      key: ws.key,
      reason: why,
      requested,
      added,
      previousScope,
      scopeGlobs: nextScope,
      decision: "widen_and_resume",
      park: reviewPark ? "review_scope_gap" : "scope_gap",
      ...(reviewPark ? { reviewRound: true } : {}),
    });
    return { workstream: store.getWorkstream(ws.id), added };
  });
}

function transferScope(store, workstreamId, options = {}) {
  const {
    glob,
    actor = "owner",
    reason = null,
  } = options && typeof options === "object" ? options : {};
  assertOwnerOnly(actor, "only the owner can move a scope path");
  const db = store.db;
  if (!db) throw new TypeError("transferScope requires a v2 store with an open db");
  const orgId = store.orgId;
  const id = String(workstreamId || "");

  return withTransaction(db, () => {
    const ws = db
      .prepare("SELECT * FROM workstreams WHERE id = ? AND org_id = ?")
      .get(id, orgId);
    if (!ws) throw errorWith(404, "workstream not found");

    const requested = normalizeScope([glob]);
    if (requested.length !== 1) throw errorWith(400, "glob required");
    const g = requested[0];
    if (!isSafeScopeGlob(g)) throw errorWith(400, `invalid scope glob: ${g}`);

    const holder = lockHolderFor(store, ws.id, g);
    if (!holder) throw errorWith(409, `no other stream holds ${g}`);
    if (holder.running) {
      throw errorWith(
        409,
        `${holder.key} is running and holds ${g}; wait for it or depend on it`,
        "E03"
      );
    }

    const from = db
      .prepare("SELECT * FROM workstreams WHERE id = ? AND org_id = ?")
      .get(holder.workstreamId, orgId);
    if (!from) throw errorWith(409, `no other stream holds ${g}`);

    const why = cleanReason(reason) || `moved from ${from.key}`;
    const auditActor = String(actor ?? "").trim() || "owner";
    const fromBefore = normalizeScope(parseJson(from.scope_globs, []));
    const left = fromBefore.filter((x) => x !== g);
    const gap = ws.state === WorkstreamState.waiting_human
      ? buildWorkstreamItem(store, ws, now()).scope
      : null;

    db.prepare(
      "DELETE FROM scope_locks WHERE workstream_id = ? AND resource_key = ? AND org_id = ?"
    ).run(from.id, g, orgId);
    db.prepare(
      "UPDATE workstreams SET scope_globs = ?, updated_at = ? WHERE id = ?"
    ).run(JSON.stringify(left), now(), from.id);
    appendProgressEvent(db, {
      orgId,
      epicId: from.epic_id,
      workstreamId: from.id,
      payload: {
        summary: `${from.key}: ${actor} moved ${g} to ${ws.key}${why ? ` (${String(why).slice(0, 300)})` : ""}`,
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
      reason: why,
    });
    const after = db
      .prepare("SELECT scope_globs FROM workstreams WHERE id = ?")
      .get(ws.id);
    const nextScope = normalizeScope(parseJson(after?.scope_globs, []));
    if (gap?.asked.includes(g) && gap.asked.every((path) => scopeCovers(nextScope, path))) {
      if (latestPark(db, ws.id)?.type === "review_verdict") {
        store.allowFixup(ws.id, { actor, reason: why });
      } else {
        store.resumeWorkstream(ws.id, { actor, reason: why });
      }
    }
    insertAudit(db, orgId, auditActor, "workstream.scope_transfer", {
      workstreamId: ws.id,
      key: ws.key,
      reason: why,
      glob: g,
      requested: [g],
      added,
      fromWorkstreamId: from.id,
      fromKey: from.key,
      previousScope: normalizeScope(parseJson(ws.scope_globs, [])),
      scopeGlobs: nextScope,
      fromScopeGlobs: left,
      decision: "share_scope_path",
    });
    return {
      workstream: store.getWorkstream(ws.id),
      from: store.getWorkstream(from.id),
      added,
    };
  });
}

/** Wrap a v2 store with the WS2 scope-gap card feed + audited scope decisions. */
export function installScopeCardSupport(store) {
  if (!store || typeof store !== "object") {
    throw new TypeError("installScopeCardSupport requires a v2 store");
  }
  if (INSTALLED.has(store)) return store;
  INSTALLED.add(store);

  const previousListNeedsYou =
    typeof store.listNeedsYou === "function" ? store.listNeedsYou : null;
  store.listNeedsYou = function listNeedsYouWithScopeCards() {
    return buildNeedsYouFeed(this, previousListNeedsYou);
  };
  store.scopeDecision = function scopeDecisionWithAudit(workstreamId, options = {}) {
    return scopeDecision(this, workstreamId, options);
  };
  store.transferScope = function transferScopeWithAudit(workstreamId, options = {}) {
    return transferScope(this, workstreamId, options);
  };
  return store;
}

export const __test = { normalizeScope, scopeCovers, isSafeScopeGlob, actionFor };
