import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { installWaitingSupport } from "../../src/ws1-server/index.mjs";
import { readAuditLog } from "../v2/fixtures/m1.mjs";

function setup(t, workstreams) {
  const dir = mkdtempSync(join(tmpdir(), "seos-ws1-store-"));
  const store = installWaitingSupport(
    createV2Store(join(dir, "ws1.sqlite"), { orgId: "org_ws1_store" })
  );
  t.after(() => {
    try {
      store.close();
    } catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const epic = store.createEpic({ title: "WS1 epic", objective: "x" });
  store.proposePlan(epic.id, { objective: "x", workstreams, dependencies: [] });
  store.approvePlan(epic.id, { actor: "owner" });
  const ws = (key) => store.listWorkstreams({ epicId: epic.id }).find((w) => w.key === key);
  return { store, epic, ws };
}

test("WS1: installWaitingSupport is idempotent and keeps the legacy feed fields", (t) => {
  const { store, ws } = setup(t, [
    { key: "A", role: "backend", scopeGlobs: ["pkg/**"] },
    { key: "B", role: "backend", scopeGlobs: ["lib/types.ts"] },
  ]);
  assert.equal(installWaitingSupport(store), store);
  const other = store.createEpic({ title: "Draft plan", objective: "y" });
  store.proposePlan(other.id, {
    objective: "y",
    workstreams: [{ key: "Z", role: "backend", scopeGlobs: ["z/**"] }],
    dependencies: [],
  });
  store.claimWorkstream(ws("B").id);
  store.claimWorkstream(ws("A").id);
  store.parkScopeGap(ws("A").id, {
    reason: "needs the shared types",
    paths: ["lib/types.ts", "pkg/x.ts"],
  });

  const feed = store.listNeedsYou();
  assert.equal(feed.count, 2);
  const plan = feed.items.find((i) => i.kind === "plan");
  assert.equal(plan.epicId, other.id);
  assert.equal(plan.reason, "plan_approval");
  assert.match(JSON.stringify(plan.action), /approve/);
  const scope = feed.items.find((i) => i.kind === "scope");
  assert.equal(scope.key, "A");
  assert.deepEqual(scope.scope.asked, ["lib/types.ts"]);
  assert.equal(scope.scope.locks[0].key, "B");
  assert.equal(scope.scope.locks[0].running, true);
  assert.equal(scope.reason, "scope_gap");
  assert.equal(scope.repeat, undefined);
});

test("WS1: a stream paused twice in a row still reports the repeat count", (t) => {
  const { store, ws } = setup(t, [{ key: "A", role: "backend", scopeGlobs: ["pkg/**"] }]);
  store.claimWorkstream(ws("A").id);
  store.pauseWorkstream(ws("A").id, { actor: "owner", reason: "hold on" });
  store.resumeWorkstream(ws("A").id, { actor: "owner" });
  store.pauseWorkstream(ws("A").id, { actor: "owner", reason: "hold on again" });
  const [row] = store.listNeedsYou().items;
  assert.equal(row.kind, "paused");
  assert.equal(row.reason, "paused");
  assert.match(JSON.stringify(row.action), /resume/);
  assert.deepEqual(row.repeat, { count: 2, code: "paused" });
});

test("WS1: scopeDecision honours a default owner actor and audits once", (t) => {
  const { store, ws } = setup(t, [{ key: "A", role: "backend", scopeGlobs: ["pkg/**"] }]);
  store.claimWorkstream(ws("A").id);
  store.parkScopeGap(ws("A").id, { reason: "needs types", paths: ["lib/types.ts"] });
  const out = store.scopeDecision(ws("A").id, { globs: ["lib/types.ts"] });
  assert.deepEqual(out.added, ["lib/types.ts"]);
  assert.equal(ws("A").state, "ready");
  assert.deepEqual(ws("A").scopeGlobs, ["pkg/**", "lib/types.ts"]);
  assert.equal(store.listNeedsYou().count, 0);
  const audits = readAuditLog(store).filter((r) => r.action === "workstream.scope_decision");
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor, "owner");
  assert.equal(audits[0].details.workstreamId, ws("A").id);
  assert.throws(() => store.scopeDecision(ws("A").id, { globs: ["x.ts"] }), (e) => e.status === 409);
});

test("WS1: an audit write failure rolls back the scope widening and resume", (t) => {
  const { store, ws } = setup(t, [{ key: "A", role: "backend", scopeGlobs: ["pkg/**"] }]);
  const id = ws("A").id;
  store.parkScopeGap(id, { reason: "needs types", paths: ["lib/types.ts"] });
  store.db.exec(`
    CREATE TRIGGER fail_ws1_audit BEFORE INSERT ON audit_log
    WHEN NEW.action = 'workstream.scope_decision'
    BEGIN
      SELECT RAISE(ABORT, 'audit unavailable');
    END;
  `);
  assert.throws(
    () =>
      store.scopeDecision(id, {
        actor: "owner",
        reason: "widen from card",
        globs: ["lib/types.ts"],
      }),
    /audit unavailable/
  );
  const row = store.getWorkstream(id);
  assert.equal(row.state, "waiting_human");
  assert.deepEqual(row.scopeGlobs, ["pkg/**"]);
  assert.equal(
    readAuditLog(store).filter((r) => r.action === "workstream.scope_decision").length,
    0
  );
  store.db.exec("DROP TRIGGER fail_ws1_audit");
  const retried = store.scopeDecision(id, {
    actor: "owner",
    reason: "retry after audit is back",
    globs: ["lib/types.ts"],
  });
  assert.deepEqual(retried.added, ["lib/types.ts"]);
  assert.equal(store.getWorkstream(id).state, "ready");
  assert.equal(
    readAuditLog(store).filter((r) => r.action === "workstream.scope_decision").length,
    1
  );
});

test("AC-001: plan age survives issue refresh and restarts on a new proposal", (t) => {
  const start = Date.parse("2026-01-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const workstreams = [{ key: "A", role: "backend", scopeGlobs: ["pkg/**"] }];
  const { store, epic } = setup(t, workstreams);
  const propose = (objective) => store.proposePlan(epic.id, { objective, workstreams, dependencies: [] });
  const check = (since, ageSeconds) => {
    const { items } = store.listNeedsYou();
    assert.equal(items.length, 1);
    assert.equal(items[0].epicId, epic.id);
    assert.equal(items[0].reason, "plan_approval");
    assert.equal(items[0].since, new Date(since).toISOString());
    assert.equal(items[0].ageSeconds, ageSeconds);
  };

  propose("first");
  check(start, 0);
  t.mock.timers.tick(60_000);
  store.refreshEpicFromIssue(epic.id, { title: "Renamed" });
  check(start, 60);
  t.mock.timers.tick(5_000);
  propose("second");
  check(start + 65_000, 0);
});
