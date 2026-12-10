import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { createScheduler } from "@seos/core/scheduler";
import { createMockAdapter } from "@seos/adapter-mock";

const STEWARD = "agent:steward";
const PR = "https://github.com/o/r/pull/21";

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === "function") return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "seos-steward-"));
  const store = createV2Store(join(dir, "s.sqlite"), { orgId: "org_steward" });
  return { store, cleanup: () => (store.close(), rmSync(dir, { recursive: true, force: true })) };
}

function readyStreams(store, workstreams) {
  const epic = store.createEpic({ title: "Steward", objective: "steward" });
  store.proposePlan(epic.id, { objective: "steward", workstreams, dependencies: [] });
  store.approvePlan(epic.id, { actor: "owner" });
  const key = (k) => store.listWorkstreams({ epicId: epic.id }).find((w) => w.key === k);
  return { epic, key };
}

function parkAfterLaunchFailure(store, wsId) {
  return withEnv({ SEOS_V2_MAX_LAUNCH_FAILURES: "1" }, () => {
    const claim = store.claimWorkstream(wsId);
    const out = store.failLaunch(claim.correlationId, { code: "launch_failed", message: "worker offline" });
    assert.equal(out.parked, true);
    return out;
  });
}

test("steward: nothing changes until SEOS_V2_STEWARD_ACTORS names an agent", () => {
  const { store, cleanup } = tempStore();
  try {
    withEnv({ SEOS_V2_STEWARD_ACTORS: undefined }, () => {
      const { key } = readyStreams(store, [{ key: "A", role: "backend", scopeGlobs: ["pkg/**"] }]);
      parkAfterLaunchFailure(store, key("A").id);
      assert.throws(() => store.resumeWorkstream(key("A").id, { actor: STEWARD }), (e) => e.code === "E08");
      assert.throws(() => store.widenScope(key("A").id, { actor: STEWARD, globs: ["lib/**"], reason: "x" }), (e) => e.code === "E08");
    });
  } finally {
    cleanup();
  }
});

test("steward: a non-agent name in the list is ignored, so 'owner' cannot be smuggled in", () => {
  const { store, cleanup } = tempStore();
  try {
    withEnv({ SEOS_V2_STEWARD_ACTORS: "owner, agent:steward" }, () => {
      const { key } = readyStreams(store, [{ key: "A", role: "backend", scopeGlobs: ["pkg/**"] }]);
      parkAfterLaunchFailure(store, key("A").id);
      assert.throws(() => store.resumeWorkstream(key("A").id, { actor: "agent:other" }), (e) => e.code === "E08");
      const ws = store.resumeWorkstream(key("A").id, { actor: STEWARD, reason: "worker back online" });
      assert.notEqual(ws.state ?? ws.workstream?.state, "waiting_human");
    });
  } finally {
    cleanup();
  }
});

test("steward: resumes a launch-failure park but never an owner pause", () => {
  const { store, cleanup } = tempStore();
  try {
    withEnv({ SEOS_V2_STEWARD_ACTORS: STEWARD }, () => {
      const { key } = readyStreams(store, [
        { key: "A", role: "backend", scopeGlobs: ["pkg/**"] },
        { key: "B", role: "backend", scopeGlobs: ["lib/**"] },
      ]);
      parkAfterLaunchFailure(store, key("A").id);
      store.resumeWorkstream(key("A").id, { actor: STEWARD, reason: "worker back online" });
      assert.notEqual(key("A").state, "waiting_human");

      store.pauseWorkstream(key("B").id, { actor: "owner", reason: "hold until Monday" });
      assert.equal(key("B").state, "waiting_human");
      assert.throws(() => store.resumeWorkstream(key("B").id, { actor: STEWARD }), /parked for the owner/);
      store.resumeWorkstream(key("B").id, { actor: "owner" });
      assert.notEqual(key("B").state, "waiting_human");

      // Pause and cancel stay human-only.
      assert.throws(() => store.pauseWorkstream(key("B").id, { actor: STEWARD, reason: "x" }), (e) => e.code === "E08");
    });
  } finally {
    cleanup();
  }
});

test("steward: widenScope is add-only, logged, and refused while running or locked elsewhere", () => {
  const { store, cleanup } = tempStore();
  try {
    withEnv({ SEOS_V2_STEWARD_ACTORS: STEWARD }, () => {
      const { key } = readyStreams(store, [
        { key: "A", role: "backend", scopeGlobs: ["pkg/**"] },
        { key: "B", role: "backend", scopeGlobs: ["apps/api/**"] },
      ]);
      const a = key("A").id;
      assert.throws(() => store.widenScope(a, { actor: STEWARD, globs: ["lib/**"] }), /reason/);
      for (const bad of ["/etc/**", "../x/**", "a/../b", "**", "C:/x"]) {
        assert.throws(() => store.widenScope(a, { actor: STEWARD, globs: [bad], reason: "r" }), /invalid scope glob/);
      }
      const out = store.widenScope(a, { actor: STEWARD, globs: ["lib/**", "pkg/**"], reason: "reviewer F-001" });
      assert.deepEqual(out.added, ["lib/**"]);
      assert.deepEqual(key("A").scopeGlobs, ["pkg/**", "lib/**"]);
      assert.deepEqual(store.widenScope(a, { actor: STEWARD, globs: ["lib/**"], reason: "again" }).added, []);

      // B holds apps/api/** while it runs; A cannot take it.
      store.claimWorkstream(key("B").id);
      assert.throws(() => store.widenScope(a, { actor: STEWARD, globs: ["apps/api/**"], reason: "r" }), (e) => e.code === "E03");
      // B itself is running, so its scope cannot change under it.
      assert.throws(() => store.widenScope(key("B").id, { actor: "owner", globs: ["x/**"] }), /cannot widen scope/);

      // The owner needs no reason; other agents are refused.
      store.widenScope(a, { actor: "owner", globs: ["docs/**"] });
      assert.throws(() => store.widenScope(a, { actor: "agent:other", globs: ["y/**"], reason: "r" }), (e) => e.code === "E08");
    });
  } finally {
    cleanup();
  }
});

test("steward: grants one fixup after the repair limit, then hands back to the owner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-steward-fix-"));
  const store = createV2Store(join(dir, "f.sqlite"), { orgId: "org_steward_fix" });
  const saved = process.env.SEOS_V2_STEWARD_ACTORS;
  process.env.SEOS_V2_STEWARD_ACTORS = STEWARD;
  try {
    const epic = store.createEpic({ title: "Fixup", objective: "fixup" });
    store.proposePlan(epic.id, {
      objective: "fixup",
      workstreams: [
        { key: "F", role: "implementer", scopeGlobs: ["src/**"] },
        { key: "J", role: "reviewer", scopeGlobs: ["src/**"], reviewsKey: "F" },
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
      store.completeRemoteLaunch(launch.id, { ok: true, runRef: `r_${launch.id}`, state: "terminal", ...result(launch) }, { workerId: "mac-1" });
    };
    const reject = () => ({ review: { verdict: "request_changes", summary: "still broken", findings: [], headSha: "x" } });
    const pr = () => ({ prRef: PR, branch: "seos/F-x" });

    await runNext(pr);
    await runNext(reject);
    await runNext(pr);
    await runNext(reject);
    assert.equal(key("F").state, "waiting_human");
    assert.throws(() => store.allowFixup(key("F").id, { actor: "agent:other" }), /only a human/);
    // Resume would skip the fixup cap, so a steward is sent to allow-fixup instead.
    assert.throws(() => store.resumeWorkstream(key("F").id, { actor: STEWARD }), /allow-fixup/);

    store.allowFixup(key("F").id, { actor: STEWARD, reason: "findings are small" });
    assert.equal(key("F").state, "changes_requested");
    assert.equal(key("J").state, "blocked_dependency");

    await runNext(pr);
    await runNext(reject);
    assert.equal(key("F").state, "waiting_human");
    assert.throws(() => store.allowFixup(key("F").id, { actor: STEWARD }), /steward fixup budget used/);
    store.allowFixup(key("F").id, { actor: "owner" });
    assert.equal(key("F").state, "changes_requested");
  } finally {
    if (saved === undefined) delete process.env.SEOS_V2_STEWARD_ACTORS;
    else process.env.SEOS_V2_STEWARD_ACTORS = saved;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
