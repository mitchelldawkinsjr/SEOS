// F-001: restore trusts the authenticated principal, never a missing/blank/claimed body actor.
// Own file (own process): better-sqlite3 11 can crash in a GC'd Statement on Node 24 when
// this runs alongside restore-api.test.mjs; CI (Node 20) is unaffected.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { restoreWorkstream, restoreWorkstreamForStore } from "../../../control-plane/src/v2/routes.mjs";

const MIGRATIONS = resolve(dirname(fileURLToPath(import.meta.url)), "../../../control-plane/migrations");
const TS = "2026-12-17T00:00:00.000Z";

function seededDb(t) {
  const dir = mkdtempSync(join(tmpdir(), "seos-ws2-auth-"));
  const db = new Database(join(dir, "seos-v2.sqlite"));
  for (const file of readdirSync(MIGRATIONS).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  }
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.prepare("INSERT INTO organizations(id, name, created_at) VALUES ('org_local', 'org_local', ?)").run(TS);
  db.prepare("INSERT INTO repositories(id, org_id, full_name, allowlisted) VALUES ('repo_1', 'org_local', 'acme/widgets', 1)").run();
  db.prepare(
    `INSERT INTO epics(id, org_id, repo_id, title, objective, state, created_at, updated_at)
     VALUES ('epic_1', 'org_local', 'repo_1', 'E', 'O', 'active', ?, ?)`
  ).run(TS, TS);
  db.prepare(
    `INSERT INTO workstreams(id, org_id, epic_id, key, title, role, state, scope_globs, created_at, updated_at)
     VALUES ('ws_1', 'org_local', 'epic_1', 'A', 'A', 'implementer', 'cancelled', '["src/**"]', ?, ?)`
  ).run(TS, TS);
  return db;
}

const isE08 = (err) => err.status === 403 && err.code === "E08";
const restoreAudits = (db) => db.prepare("SELECT * FROM audit_log WHERE action = 'workstream.restore'").all();

test("WS2 F-001: omitted/blank actors and non-owner principals get E08 and change nothing", (t) => {
  const db = seededDb(t);
  const orgId = "org_local";
  for (const actor of [undefined, null, "", "   ", 42]) {
    assert.throws(() => restoreWorkstream(db, { orgId, workstreamId: "ws_1", actor, reason: "no identity" }), isE08, String(actor));
  }
  let lookedUp = false;
  const store = { db, orgId, getWorkstream: () => ((lookedUp = true), null) };
  for (const body of [{ actor: "owner", reason: "x" }, { reason: "x" }, { actor: "", reason: "x" }]) {
    assert.throws(() => restoreWorkstreamForStore(store, "ws_1", body, { principal: "agent" }), isE08);
  }
  assert.equal(lookedUp, false);
  assert.equal(db.prepare("SELECT state FROM workstreams WHERE id = 'ws_1'").get().state, "cancelled");
  assert.equal(restoreAudits(db).length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events").get().n, 0);

  // The authenticated owner is what gets audited, whatever the body claims.
  restoreWorkstreamForStore(store, "ws_1", { actor: "someone-else", reason: "trusted" }, { principal: "owner" });
  const audit = restoreAudits(db);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor, "owner");
  assert.equal(JSON.parse(audit[0].details_json).reason, "trusted");
});
