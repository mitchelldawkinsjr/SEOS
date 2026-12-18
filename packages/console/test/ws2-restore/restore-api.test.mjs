import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import {
  restoreWorkstream,
  restoreWorkstreamForStore,
} from "../../../control-plane/src/v2/routes.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = resolve(HERE, "../../../control-plane/migrations");
const FIXED_TS = "2026-12-17T00:00:00.000Z";

function openDb(t) {
  const dir = mkdtempSync(join(tmpdir(), "seos-ws2-"));
  const db = new Database(join(dir, "seos-v2.sqlite"));
  for (const file of readdirSync(MIGRATIONS).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  }
  db.pragma("foreign_keys = ON");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

function seedStream(db, overrides = {}) {
  const {
    orgId = "org_local",
    orgName = orgId,
    repoId = `repo_${orgId}`,
    epicId = `epic_${orgId}`,
    planId = `plan_${epicId}`,
    wsId = `ws_${orgId}`,
    key = "A",
    title = "Stream A",
    role = "implementer",
    state = "cancelled",
    scopeGlobs = ["src/**"],
    branch = "seos/A-keep",
    prRef = "https://github.com/acme/widgets/pull/7",
  } = overrides;
  db.prepare("INSERT OR IGNORE INTO organizations(id, name, created_at) VALUES (?, ?, ?)").run(
    orgId,
    orgName,
    FIXED_TS
  );
  db.prepare(
    "INSERT OR IGNORE INTO repositories(id, org_id, full_name, allowlisted) VALUES (?, ?, ?, 1)"
  ).run(repoId, orgId, "acme/widgets");
  db.prepare(
    `INSERT OR IGNORE INTO epics(id, org_id, repo_id, title, objective, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(epicId, orgId, repoId, "M1 epic", "M1 objective", "active", FIXED_TS, FIXED_TS);
  db.prepare(
    `INSERT OR IGNORE INTO plan_revisions(id, epic_id, revision, digest, plan_json, approved, approved_by, approved_at, created_at)
     VALUES (?, ?, 1, ?, ?, 1, 'owner', ?, ?)`
  ).run(planId, epicId, "a".repeat(64), "{}", FIXED_TS, FIXED_TS);
  db.prepare(
    `INSERT INTO workstreams(id, org_id, epic_id, key, title, role, state, scope_globs, branch, pr_ref, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    wsId,
    orgId,
    epicId,
    key,
    title,
    role,
    state,
    JSON.stringify(scopeGlobs),
    branch,
    prRef,
    FIXED_TS,
    FIXED_TS
  );
  return { orgId, epicId, wsId, key };
}

function auditRows(db, workstreamId) {
  return db
    .prepare(
      `SELECT id, org_id, actor, action, details_json, created_at
       FROM audit_log ORDER BY created_at ASC, rowid ASC`
    )
    .all()
    .map((row) => {
      let details = null;
      try {
        details = JSON.parse(row.details_json);
      } catch {
        details = row.details_json;
      }
      return { ...row, details };
    })
    .filter(
      (row) =>
        /restore/i.test(String(row.action || "")) &&
        (!workstreamId || JSON.stringify(row.details || {}).includes(workstreamId))
    );
}

function eventsFor(db, workstreamId) {
  return db
    .prepare("SELECT * FROM events WHERE workstream_id = ? ORDER BY sequence")
    .all(workstreamId)
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
}

function withEnv(vars, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    return fn();
  } finally {
    restore();
  }
}

test("WS2: owner restores a cancelled stream to waiting_human, preserving branch/scope and auditing actor + reason", (t) => {
  const db = openDb(t);
  const { orgId, wsId, epicId } = seedStream(db);
  const reason = "Cancelled by mistake";
  const result = restoreWorkstreamForStore(
    { db, orgId },
    wsId,
    { actor: "owner", reason }
  );

  assert.equal(result.workstream.state, "waiting_human");
  assert.equal(result.workstream.status, "waiting_human");
  assert.equal(result.workstream.branch, "seos/A-keep");
  assert.deepEqual(result.workstream.scopeGlobs, ["src/**"]);
  assert.equal(result.workstream.prRef, "https://github.com/acme/widgets/pull/7");
  assert.equal(result.workstream.epicId, epicId);
  assert.equal(result.workstream.lease, null);

  const row = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(wsId);
  assert.equal(row.state, "waiting_human");
  assert.equal(row.branch, "seos/A-keep");
  assert.deepEqual(JSON.parse(row.scope_globs), ["src/**"]);
  assert.notEqual(row.updated_at, FIXED_TS);

  const audit = auditRows(db, wsId);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor, "owner");
  assert.equal(audit[0].org_id, orgId);
  assert.match(audit[0].action, /restore/i);
  assert.equal(audit[0].details.reason, reason);
  assert.equal(audit[0].details.workstreamId, wsId);
  assert.equal(audit[0].details.previousState, "cancelled");
  assert.equal(audit[0].details.state, "waiting_human");

  const events = eventsFor(db, wsId);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "restored");
  assert.equal(events[0].sequence, 1);
  assert.equal(events[0].payload.actor, "owner");
  assert.equal(events[0].payload.reason, reason);
  assert.match(events[0].payload.summary, /Cancelled by mistake/);
});

test("WS2: restore details serializer adapter uses store.getWorkstream when available", (t) => {
  const db = openDb(t);
  const { orgId, wsId } = seedStream(db);
  const detailed = { id: wsId, state: "waiting_human", fromStore: true };
  let lookedUp = null;
  const result = restoreWorkstreamForStore(
    {
      db,
      orgId,
      getWorkstream: (id) => {
        lookedUp = id;
        return detailed;
      },
    },
    wsId,
    { actor: "owner", reason: "use detailed serializer" }
  );
  assert.equal(lookedUp, wsId);
  assert.equal(result.workstream, detailed);
  assert.equal(db.prepare("SELECT state FROM workstreams WHERE id = ?").get(wsId).state, "waiting_human");
});

test("WS2: agents and configured stewards get E08 and change nothing", (t) => {
  const db = openDb(t);
  const { orgId, wsId } = seedStream(db);
  for (const actor of ["agent:bot", "agent:steward", "Agent:Steward", "agent:owner"]) {
    withEnv({ SEOS_V2_STEWARD_ACTORS: "agent:steward" }, () => {
      assert.throws(
        () => restoreWorkstream(db, { orgId, workstreamId: wsId, actor, reason: "agent attempt" }),
        (err) => err.status === 403 && err.code === "E08",
        `${actor} must be refused with E08`
      );
    });
  }
  const row = db.prepare("SELECT state FROM workstreams WHERE id = ?").get(wsId);
  assert.equal(row.state, "cancelled");
  assert.equal(auditRows(db, wsId).length, 0);
  assert.equal(eventsFor(db, wsId).length, 0);
});

test("WS2: missing or blank reason is refused with 400 and writes nothing", (t) => {
  const db = openDb(t);
  const { orgId, wsId } = seedStream(db);
  for (const body of [
    { actor: "owner" },
    { actor: "owner", reason: "" },
    { actor: "owner", reason: "   " },
    { actor: "owner", reason: null },
    { actor: "owner", reason: 42 },
  ]) {
    assert.throws(
      () => restoreWorkstream(db, { orgId, workstreamId: wsId, ...body }),
      (err) => err.status === 400,
      JSON.stringify(body)
    );
  }
  assert.equal(db.prepare("SELECT state FROM workstreams WHERE id = ?").get(wsId).state, "cancelled");
  assert.equal(auditRows(db, wsId).length, 0);
  assert.equal(eventsFor(db, wsId).length, 0);
});

test("WS2: restore refuses non-cancelled streams with 409 and writes nothing", (t) => {
  const db = openDb(t);
  const states = [
    "ready",
    "queued",
    "leased",
    "running",
    "validating",
    "review",
    "waiting_human",
    "blocked_dependency",
    "changes_requested",
    "completed",
    "merged",
  ];
  for (const [index, state] of states.entries()) {
    const { orgId, epicId, wsId } = seedStream(db, {
      orgId: `org_${index}`,
      repoId: `repo_${index}`,
      epicId: `epic_${index}`,
      planId: `plan_${index}`,
      wsId: `ws_${index}`,
      key: `K${index}`,
      state,
    });
    assert.throws(
      () => restoreWorkstream(db, { orgId, workstreamId: wsId, actor: "owner", reason: "wrong state" }),
      (err) => err.status === 409,
      state
    );
    assert.equal(db.prepare("SELECT state FROM workstreams WHERE id = ?").get(wsId).state, state);
    assert.equal(auditRows(db, wsId).length, 0);
    assert.equal(eventsFor(db, wsId).length, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE epic_id = ?").get(epicId).n, 0);
  }
});

test("WS2: restore is tenant-scoped: another org's cancelled stream is 404 and untouched", (t) => {
  const db = openDb(t);
  const other = seedStream(db, {
    orgId: "org_m1_other",
    repoId: "repo_other",
    epicId: "epic_other",
    planId: "plan_other",
    wsId: "ws_other",
    key: "Z",
    branch: "seos/Z-keep",
  });
  assert.throws(
    () =>
      restoreWorkstream(db, {
        orgId: "org_local",
        workstreamId: other.wsId,
        actor: "owner",
        reason: "must not cross tenants",
      }),
    (err) => err.status === 404
  );
  assert.equal(
    db.prepare("SELECT state FROM workstreams WHERE id = ?").get(other.wsId).state,
    "cancelled"
  );
  assert.equal(auditRows(db, other.wsId).length, 0);
  assert.equal(eventsFor(db, other.wsId).length, 0);

  const restored = restoreWorkstream(db, {
    orgId: other.orgId,
    workstreamId: other.wsId,
    actor: "owner",
    reason: "own tenant restore",
  });
  assert.equal(restored.workstream.state, "waiting_human");
  const audit = auditRows(db, other.wsId);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].org_id, other.orgId);
});

test("WS2: duplicate restore is 409 and does not duplicate audit or events", (t) => {
  const db = openDb(t);
  const { orgId, wsId } = seedStream(db);
  const first = restoreWorkstream(db, {
    orgId,
    workstreamId: wsId,
    actor: "owner",
    reason: "first restore",
  });
  assert.equal(first.workstream.state, "waiting_human");
  assert.throws(
    () =>
      restoreWorkstream(db, {
        orgId,
        workstreamId: wsId,
        actor: "owner",
        reason: "duplicate retry",
      }),
    (err) => err.status === 409
  );
  assert.equal(auditRows(db, wsId).length, 1);
  assert.equal(eventsFor(db, wsId).length, 1);
  assert.equal(auditRows(db, wsId)[0].details.reason, "first restore");
});

test("WS2: state change, event and audit are atomic (audit failure rolls back everything)", (t) => {
  const db = openDb(t);
  const { orgId, wsId } = seedStream(db);
  db.exec(`
    CREATE TRIGGER fail_restore_audit BEFORE INSERT ON audit_log
    BEGIN
      SELECT RAISE(ABORT, 'audit unavailable');
    END;
  `);
  assert.throws(
    () =>
      restoreWorkstream(db, {
        orgId,
        workstreamId: wsId,
        actor: "owner",
        reason: "should roll back",
      }),
    /audit unavailable/
  );
  assert.equal(db.prepare("SELECT state FROM workstreams WHERE id = ?").get(wsId).state, "cancelled");
  assert.equal(auditRows(db, wsId).length, 0);
  assert.equal(eventsFor(db, wsId).length, 0);

  db.exec("DROP TRIGGER fail_restore_audit");
  const restored = restoreWorkstream(db, {
    orgId,
    workstreamId: wsId,
    actor: "owner",
    reason: "retry after audit is back",
  });
  assert.equal(restored.workstream.state, "waiting_human");
  assert.equal(auditRows(db, wsId).length, 1);
  assert.equal(eventsFor(db, wsId).length, 1);
});

test("WS2: restore clears any dangling lease/locks so the restored stream can be resumed and claimed", (t) => {
  const db = openDb(t);
  const { orgId, wsId } = seedStream(db);
  db.prepare(
    `INSERT INTO leases(id, workstream_id, holder, fence_token, expires_at, created_at)
     VALUES ('lease_stale', ?, 'worker-1', 1, ?, ?)`
  ).run(wsId, FIXED_TS, FIXED_TS);
  db.prepare(
    `INSERT INTO scope_locks(id, org_id, repo_id, resource_key, workstream_id, created_at)
     VALUES ('lock_stale', ?, 'repo_org_local', 'src/**', ?, ?)`
  ).run(orgId, wsId, FIXED_TS);
  restoreWorkstream(db, { orgId, workstreamId: wsId, actor: "owner", reason: "clear stale lease" });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM leases WHERE workstream_id = ?").get(wsId).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scope_locks WHERE workstream_id = ?").get(wsId).n, 0);
});

test("WS2: restore follows the epic's existing event sequence and trims the adapter id", (t) => {
  const db = openDb(t);
  const { orgId, epicId, wsId } = seedStream(db);
  db.prepare(
    `INSERT INTO events(id, org_id, epic_id, workstream_id, sequence, type, visibility, payload_json, created_at)
     VALUES ('evt_prior', ?, ?, NULL, 41, 'progress', 'epic', '{}', ?)`
  ).run(orgId, epicId, FIXED_TS);
  const seen = [];
  const result = restoreWorkstreamForStore(
    {
      db,
      orgId,
      getWorkstream: (id) => {
        seen.push(id);
        return null;
      },
    },
    `  ${wsId}  `,
    { actor: "owner", reason: "  continue this stream  " }
  );
  assert.equal(result.workstream.id, wsId);
  assert.equal(result.workstream.state, "waiting_human");
  assert.deepEqual(seen, [wsId]);
  const events = eventsFor(db, wsId);
  assert.equal(events.length, 1);
  assert.equal(events[0].sequence, 42);
  assert.equal(events[0].payload.reason, "continue this stream");
  assert.equal(auditRows(db, wsId)[0].details.reason, "continue this stream");
});
