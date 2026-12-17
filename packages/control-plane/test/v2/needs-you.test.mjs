import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";

function setup(workstreams, dependencies = []) {
  const dir = mkdtempSync(join(tmpdir(), "seos-needs-you-"));
  const store = createV2Store(join(dir, "n.sqlite"), { orgId: "org_needs_you" });
  const epic = store.createEpic({ title: "Needs you", objective: "x" });
  store.proposePlan(epic.id, { objective: "x", workstreams, dependencies });
  store.approvePlan(epic.id, { actor: "owner" });
  const ws = (k) => store.listWorkstreams({ epicId: epic.id }).find((w) => w.key === k);
  return { store, epic, ws, cleanup: () => (store.close(), rmSync(dir, { recursive: true, force: true })) };
}

test("needs-you: lists plan approvals and a scope request with its paths and lock holder", () => {
  const { store, ws, cleanup } = setup([
    { key: "A", role: "backend", scopeGlobs: ["pkg/**"] },
    { key: "B", role: "backend", scopeGlobs: ["lib/types.ts"] },
  ]);
  try {
    const other = store.createEpic({ title: "Draft plan", objective: "y" });
    store.proposePlan(other.id, { objective: "y", workstreams: [{ key: "Z", role: "backend", scopeGlobs: ["z/**"] }], dependencies: [] });
    store.claimWorkstream(ws("B").id);
    store.claimWorkstream(ws("A").id);
    store.parkScopeGap(ws("A").id, { reason: "needs the shared types", paths: ["lib/types.ts", "pkg/x.ts"] });

    const { items, count } = store.listNeedsYou();
    assert.equal(count, 2);
    const plan = items.find((i) => i.kind === "plan");
    assert.equal(plan.epicId, other.id);
    const scope = items.find((i) => i.kind === "scope");
    assert.equal(scope.key, "A");
    assert.deepEqual(scope.scope.asked, ["lib/types.ts"], "paths already covered are left out");
    assert.equal(scope.scope.locks.length, 1);
    assert.equal(scope.scope.locks[0].key, "B");
    assert.equal(scope.scope.locks[0].running, true);
    assert.equal(scope.repeat, undefined);
  } finally {
    cleanup();
  }
});

test("needs-you: a stream parked twice in a row for the same reason is flagged", () => {
  const { store, ws, cleanup } = setup([{ key: "A", role: "backend", scopeGlobs: ["pkg/**"] }]);
  try {
    store.claimWorkstream(ws("A").id);
    store.pauseWorkstream(ws("A").id, { actor: "owner", reason: "hold on" });
    store.resumeWorkstream(ws("A").id, { actor: "owner" });
    store.pauseWorkstream(ws("A").id, { actor: "owner", reason: "hold on again" });
    const [row] = store.listNeedsYou().items;
    assert.equal(row.kind, "paused");
    assert.deepEqual(row.repeat, { count: 2, code: "paused" });
  } finally {
    cleanup();
  }
});

test("scope-decision: adds the paths and resumes in one step; owner only", () => {
  const { store, ws, cleanup } = setup([{ key: "A", role: "backend", scopeGlobs: ["pkg/**"] }]);
  try {
    store.claimWorkstream(ws("A").id);
    store.parkScopeGap(ws("A").id, { reason: "needs types", paths: ["lib/types.ts"] });
    assert.throws(() => store.scopeDecision(ws("A").id, { globs: ["lib/types.ts"], actor: "agent:steward" }), (e) => e.code === "E08");
    const out = store.scopeDecision(ws("A").id, { globs: ["lib/types.ts"], actor: "owner" });
    assert.deepEqual(out.added, ["lib/types.ts"]);
    assert.equal(ws("A").state, "ready");
    assert.deepEqual(ws("A").scopeGlobs, ["pkg/**", "lib/types.ts"]);
    assert.equal(store.listNeedsYou().count, 0);
    assert.throws(() => store.scopeDecision(ws("A").id, { globs: ["x.ts"] }), (e) => e.status === 409);
  } finally {
    cleanup();
  }
});

test("scope transfer: refused while the holder runs; moves path and lock once it is parked", () => {
  const { store, ws, cleanup } = setup([
    { key: "A", role: "backend", scopeGlobs: ["pkg/**"] },
    { key: "B", role: "backend", scopeGlobs: ["lib/types.ts", "lib/b/**"] },
  ]);
  try {
    store.claimWorkstream(ws("B").id);
    store.claimWorkstream(ws("A").id);
    store.parkScopeGap(ws("A").id, { reason: "needs types", paths: ["lib/types.ts"] });
    assert.throws(() => store.scopeDecision(ws("A").id, { globs: ["lib/types.ts"] }), (e) => e.code === "E03");
    assert.throws(() => store.transferScope(ws("A").id, { glob: "lib/types.ts" }), (e) => e.code === "E03" && /B is running/.test(e.message));
    assert.equal(store.listScopeLocks().locks.filter((l) => l.key === "B").length, 2);

    store.pauseWorkstream(ws("B").id, { actor: "owner" }); // paused streams keep their locks
    const out = store.transferScope(ws("A").id, { glob: "lib/types.ts" });
    assert.deepEqual(out.added, ["lib/types.ts"]);
    assert.deepEqual(ws("B").scopeGlobs, ["lib/b/**"]);
    assert.deepEqual(store.listScopeLocks().locks.map((l) => l.glob), ["lib/b/**"]);
    store.scopeDecision(ws("A").id, { globs: ["lib/types.ts"] });
    assert.equal(ws("A").state, "ready");
  } finally {
    cleanup();
  }
});

test("depends-on: makes a stream wait, and refuses loops and other epics", () => {
  const { store, ws, cleanup } = setup(
    [
      { key: "A", role: "backend", scopeGlobs: ["a/**"] },
      { key: "B", role: "backend", scopeGlobs: ["b/**"] },
    ],
    [{ from: "A", to: "B" }]
  );
  try {
    assert.equal(ws("B").state, "blocked_dependency");
    assert.throws(() => store.addDependency(ws("A").id, { onWorkstreamId: ws("B").id }), (e) => e.status === 409 && /loop/.test(e.message));
    const other = store.createEpic({ title: "Other", objective: "z" });
    store.proposePlan(other.id, { objective: "z", workstreams: [{ key: "C", role: "backend", scopeGlobs: ["c/**"] }], dependencies: [] });
    store.approvePlan(other.id, { actor: "owner" });
    const cId = store.listWorkstreams({ epicId: other.id })[0].id;
    assert.throws(() => store.addDependency(cId, { onWorkstreamId: ws("A").id }), (e) => /another epic/.test(e.message));
  } finally {
    cleanup();
  }
});

test("depends-on: a ready stream becomes blocked on its new dependency", () => {
  const { store, ws, cleanup } = setup([
    { key: "A", role: "backend", scopeGlobs: ["a/**"] },
    { key: "B", role: "backend", scopeGlobs: ["b/**"] },
  ]);
  try {
    assert.equal(ws("B").state, "ready");
    store.addDependency(ws("B").id, { onWorkstreamId: ws("A").id });
    assert.equal(ws("B").state, "blocked_dependency");
  } finally {
    cleanup();
  }
});
