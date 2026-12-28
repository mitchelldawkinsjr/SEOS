import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { createScheduler } from "@seos/core/scheduler";
import { createMockAdapter } from "@seos/adapter-mock";

const PR = "https://github.com/o/r/pull/7";

async function reviewPark(findings) {
  const dir = mkdtempSync(join(tmpdir(), "seos-auto-scope-"));
  const store = createV2Store(join(dir, "s.sqlite"), { orgId: "org_auto_scope" });
  const epic = store.createEpic({ title: "Auto scope", objective: "x" });
  store.proposePlan(epic.id, {
    objective: "x",
    workstreams: [
      { key: "F", role: "implementer", scopeGlobs: ["src/timer/**"] },
      { key: "J", role: "reviewer", scopeGlobs: ["src/timer/**"], reviewsKey: "F" },
    ],
    dependencies: [{ from: "F", to: "J" }],
  });
  store.approvePlan(epic.id, { actor: "owner" });
  store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
  const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
  const key = (k) => store.listWorkstreams({ epicId: epic.id }).find((w) => w.key === k);
  const runNext = async (result) => {
    await scheduler.tick({ holder: "t" });
    const launch = store.claimRemoteLaunch("mac-1");
    assert.ok(launch, "a launch was queued");
    store.completeRemoteLaunch(launch.id, { ok: true, runRef: `r_${launch.id}`, state: "terminal", ...result }, { workerId: "mac-1" });
  };
  await runNext({ prRef: PR, branch: "seos/F-x" });
  await runNext({ review: { verdict: "request_changes", summary: "The fix needs files outside the approved scope; widen it.", findings, headSha: "x" } });
  assert.equal(key("F").state, "waiting_human", "parked for a scope change");
  return { store, key, cleanup: () => (store.close(), rmSync(dir, { recursive: true, force: true })) };
}

test("auto-scope: off by default; on, a scope-gap review gets the named paths and a fixup", async () => {
  const { store, key, cleanup } = await reviewPark([
    { id: "F-001", issue: "The paused state loses time; src/lib/state.ts has the same flaw, outside this scope.", fix: "Owner widens the scope to src/lib/state.ts and src/lib/contracts.ts." },
  ]);
  try {
    assert.deepEqual(store.sweepAutoScope(), [], "nothing happens while the toggle is off");
    assert.equal(key("F").state, "waiting_human");
    assert.throws(() => store.setAutoScope(true, { actor: "agent:steward" }), (e) => e.code === "E08");
    store.setAutoScope(true, { actor: "owner" });
    assert.equal(store.getCapabilities().autoScope, true);
    const out = store.sweepAutoScope();
    assert.deepEqual(out.map((o) => o.added), [["src/lib/state.ts", "src/lib/contracts.ts"]]);
    assert.equal(key("F").state, "changes_requested");
    assert.deepEqual(key("F").scopeGlobs, ["src/timer/**", "src/lib/state.ts", "src/lib/contracts.ts"]);
    assert.deepEqual(store.sweepAutoScope(), [], "nothing left to approve");
  } finally {
    cleanup();
  }
});

test("auto-scope: broad or risky requests stay parked for the owner, logged once", async () => {
  const { store, key, cleanup } = await reviewPark([
    { id: "F-001", issue: "Needs CI and dependency changes outside the scope.", fix: "Widen the scope to src/** , .github/workflows/ci.yml and package.json." },
  ]);
  try {
    store.setAutoScope(true);
    const [first] = store.sweepAutoScope();
    assert.equal(first.skipped, "only the owner can add src/**, .github/workflows/ci.yml, package.json", "names what the owner must decide");
    assert.equal(key("F").state, "waiting_human");
    assert.deepEqual(store.sweepAutoScope(), [], "the same park is not retried every tick");
  } finally {
    cleanup();
  }
});

test("auto-scope: an attempt's scope gap gets its paths and the stream resumes", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-auto-scope-gap-"));
  const store = createV2Store(join(dir, "g.sqlite"), { orgId: "org_auto_scope_gap" });
  try {
    const epic = store.createEpic({ title: "Gap", objective: "x" });
    store.proposePlan(epic.id, { objective: "x", workstreams: [{ key: "A", role: "backend", scopeGlobs: ["pkg/**"] }], dependencies: [] });
    store.approvePlan(epic.id, { actor: "owner" });
    const a = () => store.listWorkstreams({ epicId: epic.id }).find((w) => w.key === "A");
    store.claimWorkstream(a().id);
    store.parkScopeGap(a().id, { reason: "needs the shared types", paths: ["lib/types.ts", "pkg/x.ts"] });
    assert.equal(a().state, "waiting_human");
    store.setAutoScope(true);
    assert.deepEqual(store.sweepAutoScope().map((o) => o.added), [["lib/types.ts"]]);
    assert.notEqual(a().state, "waiting_human");
    assert.deepEqual(a().scopeGlobs, ["pkg/**", "lib/types.ts"]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("allow-fixup: a scope-gap park needs the scope widened first, or an explicit in-scope round", async () => {
  const { store, key, cleanup } = await reviewPark([
    {
      id: "F-001",
      issue: "Browser tests skip in CI; .seos/scope-gap.json asks for it.",
      fix: "Owner widens the scope to .github/workflows/ci.yml.",
    },
  ]);
  try {
    assert.throws(
      () => store.allowFixup(key("F").id, { actor: "owner" }),
      (e) => e.status === 409 && e.code === "scope_gap" && /\(\.github\/workflows\/ci\.yml\)/.test(e.message),
      "a plain round cannot clear a scope gap; .seos/ notes are not named"
    );
    assert.equal(key("F").state, "waiting_human", "nothing changed");
    store.widenScope(key("F").id, { globs: [".github/workflows/ci.yml"], actor: "owner" });
    store.allowFixup(key("F").id, { actor: "owner" });
    assert.equal(key("F").state, "changes_requested");
  } finally {
    cleanup();
  }
});

test("allow-fixup: inScope grants a round on a scope-gap park without widening", async () => {
  const { store, key, cleanup } = await reviewPark([{ id: "F-001", issue: "Needs src/lib/state.ts, outside this scope." }]);
  try {
    store.allowFixup(key("F").id, { actor: "owner", inScope: true });
    assert.equal(key("F").state, "changes_requested");
    assert.deepEqual(key("F").scopeGlobs, ["src/timer/**"]);
  } finally {
    cleanup();
  }
});
