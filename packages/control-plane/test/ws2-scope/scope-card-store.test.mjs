import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { installScopeCardSupport } from "../../src/ws2-scope/index.mjs";
import {
  createWaitingFixture,
  feedItemsForWorkstream,
  readAuditLog,
  scopeAuditRows,
} from "./fixtures.mjs";

test("WS2: scopeDecision is atomic — an audit failure rolls back widening, resume and card changes", async (t) => {
  const w = await createWaitingFixture(t);
  const seeded = await w.seedEpic({
    title: "Audit atomicity",
    workstreams: [{ key: "A", title: "Needs shared types", role: "implementer", scopeGlobs: ["pkg/**"] }],
  });
  const ws = seeded.byKey.A;
  w.parkScopeGap(ws, { paths: ["lib/types.ts"], reason: "needs shared types" });

  w.store.db.exec(`
    CREATE TRIGGER fail_scope_audit BEFORE INSERT ON audit_log
    WHEN NEW.action LIKE 'workstream.scope%'
    BEGIN
      SELECT RAISE(ABORT, 'audit unavailable');
    END;
  `);
  const failed = await w.scopeDecision(ws.id, {
    actor: "owner",
    reason: "should roll back",
    globs: ["lib/types.ts"],
  });
  assert.equal(failed.status, 500, JSON.stringify(failed.json));
  assert.match(String(failed.json.error), /audit unavailable/);
  const row = await w.getWorkstream(ws.id);
  assert.equal(row.state, "waiting_human", "state change rolled back");
  assert.deepEqual(row.scopeGlobs, ["pkg/**"], "scope widening rolled back");
  assert.equal(scopeAuditRows(w.store, ws.id).length, 0);
  const events = w.store.db
    .prepare("SELECT payload_json FROM events WHERE workstream_id = ?")
    .all(ws.id)
    .map((r) => JSON.parse(r.payload_json));
  assert.equal(events.some((p) => p.code === "scope_widened"), false, "scope_widened rolled back");
  assert.equal(
    feedItemsForWorkstream(await w.feed(), ws.id).length,
    1,
    "the stream is still waiting on the card"
  );

  w.store.db.exec("DROP TRIGGER fail_scope_audit");
  const retried = await w.scopeDecision(ws.id, {
    actor: "owner",
    reason: "retry after audit is back",
    globs: ["lib/types.ts"],
  });
  assert.equal(retried.status, 200, JSON.stringify(retried.json));
  assert.equal((await w.getWorkstream(ws.id)).state, "ready");
  const audit = scopeAuditRows(w.store, ws.id);
  assert.equal(audit.length, 1, "successful retry writes exactly one audit row");
  assert.equal(audit[0].actor, "owner");
  assert.match(String(audit[0].action), /scope|widen/i);
  assert.ok(JSON.stringify(audit[0].details).includes("retry after audit is back"));
});

test("WS2: a lock refusal from the card names the holder; sharing is audited; refused shares write nothing", async (t) => {
  const w = await createWaitingFixture(t);
  const seeded = await w.seedEpic({
    title: "Held path audit",
    workstreams: [
      { key: "A", title: "Needs shared types", role: "implementer", scopeGlobs: ["pkg/**"] },
      { key: "B", title: "Holds shared types", role: "implementer", scopeGlobs: ["lib/types.ts", "lib/b/**"] },
    ],
  });
  const { A, B } = seeded.byKey;
  w.claim(B.id, "m2-holder");
  w.parkScopeGap(A, { paths: ["lib/types.ts", "lib/free.ts"], reason: "needs shared types" });

  const refused = await w.scopeDecision(A.id, {
    actor: "owner",
    reason: "try both",
    globs: ["lib/types.ts", "lib/free.ts"],
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
  assert.equal(refused.json.code, "E03");
  assert.match(String(refused.json.error), /B/, "the refusal names the stream holding the path");
  assert.equal((await w.getWorkstream(A.id)).state, "waiting_human");
  assert.deepEqual((await w.getWorkstream(A.id)).scopeGlobs, ["pkg/**"]);
  assert.equal(scopeAuditRows(w.store, A.id).length, 0);

  const refusedShare = await w.transferScope(A.id, {
    actor: "owner",
    glob: "lib/types.ts",
    reason: "share while B runs",
  });
  assert.equal(refusedShare.status, 409, JSON.stringify(refusedShare.json));
  assert.equal(refusedShare.json.code, "E03");
  assert.equal(scopeAuditRows(w.store, A.id).length, 0, "refused share writes no audit");
  assert.ok((await w.getWorkstream(B.id)).scopeGlobs.includes("lib/types.ts"));

  // Pausing frees sharing; a failed audit on the share must roll the move back.
  const paused = await w.pause(B.id, { actor: "owner", reason: "pause holder" });
  assert.equal(paused.status, 200, JSON.stringify(paused.json));
  w.store.db.exec(`
    CREATE TRIGGER fail_share_audit BEFORE INSERT ON audit_log
    WHEN NEW.action LIKE 'workstream.scope%'
    BEGIN
      SELECT RAISE(ABORT, 'audit unavailable');
    END;
  `);
  const failedShare = await w.transferScope(A.id, {
    actor: "owner",
    glob: "lib/types.ts",
    reason: "share should roll back",
  });
  assert.equal(failedShare.status, 500, JSON.stringify(failedShare.json));
  assert.match(String(failedShare.json.error), /audit unavailable/);
  assert.ok((await w.getWorkstream(B.id)).scopeGlobs.includes("lib/types.ts"), "holder keeps path on rollback");
  assert.equal((await w.getWorkstream(A.id)).scopeGlobs.includes("lib/types.ts"), false);
  assert.equal(scopeAuditRows(w.store, A.id).length, 0);
  w.store.db.exec("DROP TRIGGER fail_share_audit");

  const shareReason = "Owner shares lib/types.ts with A";
  const shared = await w.transferScope(A.id, {
    actor: "owner",
    glob: "lib/types.ts",
    reason: shareReason,
  });
  assert.equal(shared.status, 200, JSON.stringify(shared.json));
  assert.deepEqual(shared.json.added, ["lib/types.ts"]);
  const shareAudit = readAuditLog(w.store).filter(
    (row) =>
      /scope|widen|share|transfer/i.test(String(row.action || "")) &&
      JSON.stringify(row.details || {}).includes(shareReason)
  );
  assert.equal(shareAudit.length, 1, "the share writes exactly one audit row");
  assert.equal(shareAudit[0].actor, "owner");
  assert.match(String(shareAudit[0].action), /transfer|share/i);
  assert.equal(shareAudit[0].details.workstreamId, A.id);
  assert.equal(shareAudit[0].details.fromWorkstreamId, B.id);
  assert.equal(shareAudit[0].details.glob, "lib/types.ts");
  assert.equal(shareAudit[0].details.reason, shareReason);
  assert.equal(shareAudit[0].details.key, "A");
  assert.equal(shareAudit[0].details.fromKey, "B");

  const afterShareFeed = await w.feed();
  const card = feedItemsForWorkstream(afterShareFeed, A.id)[0];
  assert.deepEqual(card.scope.locks, [], "the card no longer shows a lock after the share");
  assert.deepEqual(card.scope.asked, ["lib/free.ts"], "the shared path is now covered, so only the rest is asked");
  assert.deepEqual(card.scope.current, ["pkg/**", "lib/types.ts"]);
});

test("WS2: installScopeCardSupport is idempotent and decorates a wrapped feed without dropping its items", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "seos-ws2-install-"));
  const store = createV2Store(join(dir, "ws2.sqlite"), { orgId: "org_ws2_install" });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const customSince = "2026-01-01T00:00:00.000Z";
  store.listNeedsYou = () => ({
    asOf: "2026-01-01T00:01:00.000Z",
    count: 1,
    items: [
      {
        id: "login:worker-1",
        kind: "login",
        workerId: "worker-1",
        title: "Login needed",
        summary: "Claude is not logged in",
        since: customSince,
      },
    ],
  });

  assert.equal(installScopeCardSupport(store), store);
  assert.equal(installScopeCardSupport(store), store, "installing twice is a no-op");
  const feed = store.listNeedsYou();
  assert.equal(feed.count, 1);
  assert.equal(feed.items.length, 1);
  const login = feed.items[0];
  assert.equal(login.id, "login:worker-1");
  assert.equal(login.reason, "claude_login");
  assert.ok(login.action, "wrapped items get a clearing action");
  assert.equal(login.ageSeconds, 60);
  assert.equal(feed.asOf, "2026-01-01T00:01:00.000Z");
});

test("WS2: over HTTP, a round without the named files is refused with the list, then allowed on inScope", async (t) => {
  const w = await createWaitingFixture(t);
  const seeded = await w.seedEpic({
    title: "Named files",
    workstreams: [{ key: "A", title: "Needs two files", role: "implementer", scopeGlobs: ["pkg/**"] }],
  });
  const ws = seeded.byKey.A;
  w.parkScopeGap(ws, { paths: [".gitignore", "lib/types.ts"], reason: "needs both" });
  const partial = { actor: "owner", globs: ["lib/types.ts"] };

  const refused = await w.scopeDecision(ws.id, partial);
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
  assert.equal(refused.json.code, "scope_gap");
  assert.deepEqual(refused.json.files, [".gitignore"]);
  assert.deepEqual((await w.getWorkstream(ws.id)).scopeGlobs, ["pkg/**"], "nothing was saved");
  assert.equal(scopeAuditRows(w.store, ws.id).length, 0);

  const allowed = await w.scopeDecision(ws.id, { ...partial, inScope: true });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
  assert.deepEqual((await w.getWorkstream(ws.id)).scopeGlobs, ["pkg/**", "lib/types.ts"]);
});
