import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { createMockAdapter } from "@seos/adapter-mock";
import { createScheduler } from "@seos/core/scheduler";

function tempStore(orgId = "org_sched") {
  const dir = mkdtempSync(join(tmpdir(), "seos-sched-"));
  const store = createV2Store(join(dir, "sched.sqlite"), { orgId });
  return {
    store,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function approveOne(store, title = "Lifecycle") {
  const epic = store.createEpic({ title, objective: "scheduler lifecycle" });
  store.proposePlan(epic.id, {
    objective: "scheduler lifecycle",
    workstreams: [{ key: "A", role: "backend", scopeGlobs: ["pkg/**"] }],
    dependencies: [],
  });
  store.approvePlan(epic.id, { actor: "owner" });
  return { epic, ws: store.listWorkstreams({ epicId: epic.id })[0] };
}

test("tick success binds external_run_ref and marks workstream running", async () => {
  const { store, cleanup } = tempStore();
  try {
    const { ws } = approveOne(store);
    const adapter = createMockAdapter();
    const scheduler = createScheduler({ store, adapter });
    const tick = await scheduler.tick({ holder: "test" });
    assert.equal(tick.launched.length, 1);
    assert.equal(tick.launched[0].ok, true);
    assert.ok(tick.launched[0].runRef);
    assert.equal(tick.launched[0].bound, true);

    const after = store.getWorkstream(ws.id);
    assert.equal(after.state, "running");

    const reuse = store.reconcileLaunch(tick.launched[0].correlationId);
    assert.equal(reuse.action, "reuse");
    assert.equal(reuse.runRef, tick.launched[0].runRef);
  } finally {
    cleanup();
  }
});

test("tick known launch failure releases lease — workstream stays ready for retry", async () => {
  const { store, cleanup } = tempStore("org_fail");
  try {
    const { ws } = approveOne(store, "Live off");
    const adapter = {
      name: "stub-disabled",
      async capabilities() {
        return { liveAuthorized: false };
      },
      async start() {
        return {
          ok: false,
          code: "live_disabled",
          message: "OpenCode start blocked (live=false)",
        };
      },
    };
    const scheduler = createScheduler({ store, adapter });
    const tick = await scheduler.tick({ holder: "test" });
    assert.equal(tick.launched.length, 1);
    assert.equal(tick.launched[0].ok, false);
    assert.equal(tick.launched[0].code, "live_disabled");
    assert.equal(tick.launched[0].released, true);

    const after = store.getWorkstream(ws.id);
    assert.equal(after.state, "ready");

    // Second tick can claim again (no orphaned lease).
    const tick2 = await scheduler.tick({ holder: "test" });
    assert.equal(tick2.launched.length, 1);
    assert.equal(tick2.launched[0].released, true);
    assert.equal(store.getWorkstream(ws.id).state, "ready");
  } finally {
    cleanup();
  }
});

test("tick ambiguous start fails closed to recovery_required (E12)", async () => {
  const { store, cleanup } = tempStore("org_e12");
  try {
    const { ws } = approveOne(store, "Ambiguous");
    const adapter = {
      name: "stub-ambiguous",
      async capabilities() {
        return {};
      },
      async start() {
        return { ok: true }; // no runRef
      },
    };
    const scheduler = createScheduler({ store, adapter });
    const tick = await scheduler.tick({ holder: "test" });
    assert.equal(tick.launched.length, 1);
    assert.equal(tick.launched[0].ok, false);
    assert.equal(tick.launched[0].code, "E12");
    assert.equal(store.getWorkstream(ws.id).state, "recovery_required");
  } finally {
    cleanup();
  }
});

test("failLaunch refunds held metered reservation", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-rsv-"));
  const store = createV2Store(join(dir, "rsv.sqlite"), { orgId: "org_rsv" });
  try {
    // Force metered path by mutating policy on the store instance.
    store.policy.meteredEnabled = true;
    const before = store.getBudgets().meteredRemainingUsd;
    const epic = store.createEpic({ title: "Refund", objective: "rsv" });
    store.proposePlan(epic.id, {
      objective: "rsv",
      workstreams: [{ key: "A", scopeGlobs: ["x/**"] }],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const ws = store.listWorkstreams({ epicId: epic.id })[0];
    const claim = store.claimWorkstream(ws.id);
    const mid = store.getBudgets().meteredRemainingUsd;
    assert.ok(mid < before);

    store.failLaunch(claim.correlationId, {
      code: "live_disabled",
      message: "off",
    });
    const after = store.getBudgets().meteredRemainingUsd;
    assert.equal(after, before);
    assert.equal(store.getWorkstream(ws.id).state, "ready");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
