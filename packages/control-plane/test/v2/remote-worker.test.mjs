import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimMaxSeconds, createV2Store } from "../../src/v2/store.mjs";
import { claimLimitMs } from "../../src/v2/worker-board.mjs";
import { createScheduler } from "@seos/core/scheduler";
import { createMockAdapter } from "@seos/adapter-mock";

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "seos-remote-"));
  const store = createV2Store(join(dir, "remote.sqlite"), { orgId: "org_remote" });
  return {
    store,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function approveOne(store) {
  const epic = store.createEpic({ title: "Remote", objective: "remote worker path" });
  store.proposePlan(epic.id, {
    objective: "remote worker path",
    workstreams: [{ key: "A", role: "researcher", scopeGlobs: ["docs/**"] }],
    dependencies: [],
  });
  store.approvePlan(epic.id, { actor: "owner" });
  return { epic, ws: store.listWorkstreams({ epicId: epic.id })[0] };
}

test("saved matrix is used by an already-created scheduler on its next remote tick", async () => {
  const { store, cleanup } = tempStore();
  try {
    approveOne(store);
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    const original = store.getModelMatrix();
    store.setModelMatrix({ revision: original.revision, overrides: { Coordinator: "GPT-6.2 Sol" } });
    store.upsertWorkerHeartbeat({ id: "mac-1", capabilities: ["v2-remote"], busy: false });
    assert.equal((await scheduler.tick({ holder: "matrix-test" })).launched.length, 1);
    const launch = store.claimRemoteLaunch("mac-1");
    assert.equal(launch.intent.label, "GPT-6.2 Sol");
    assert.equal(launch.intent.provider, "ChatGPT Plus");
  } finally { cleanup(); }
});

test("remote tick queues launch only when worker healthy", async () => {
  const { store, cleanup } = tempStore();
  try {
    approveOne(store);
    const scheduler = createScheduler({
      store,
      adapter: createMockAdapter(),
      execution: "remote",
    });

    const blocked = await scheduler.tick({ holder: "test" });
    assert.equal(blocked.launched.length, 0);
    assert.ok(blocked.deferred.some((d) => d.code === "no_remote_worker"));

    store.upsertWorkerHeartbeat({ id: "mac-1", capabilities: ["v2-remote"], busy: false });
    const tick = await scheduler.tick({ holder: "test" });
    assert.equal(tick.launched.length, 1);
    assert.equal(tick.launched[0].pending, true);
    assert.ok(tick.launched[0].remoteLaunchId);

    const launch = store.claimRemoteLaunch("mac-1");
    assert.ok(launch);
    assert.equal(launch.state, "claimed");

    const done = store.completeRemoteLaunch(
      launch.id,
      {
        ok: true,
        runRef: "run_remote_1",
        sessionRef: "ses_remote_1",
        model: "opencode-go/glm-5.3",
        state: "terminal",
      },
      { workerId: "mac-1" }
    );
    assert.equal(done.launch.state, "done");
    const ws = store.getWorkstream(launch.workstreamId);
    assert.equal(ws.state, "completed");
    assert.equal(ws.attempt?.state, "terminal");
    assert.equal(ws.attempt?.runRef, "run_remote_1");
  } finally {
    cleanup();
  }
});

test("reclaimStaleRemoteLaunches releases abandoned claims back to ready", async () => {
  const { store, cleanup } = tempStore();
  try {
    approveOne(store);
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({
      store,
      adapter: createMockAdapter(),
      execution: "remote",
    });
    await scheduler.tick({ holder: "test" });
    const launch = store.claimRemoteLaunch("mac-1");
    assert.equal(launch.state, "claimed");
    assert.equal(store.getWorkstream(launch.workstreamId).state, "leased");

    // Pretend the worker died immediately after claim.
    store.upsertWorkerHeartbeat({
      id: "mac-1",
      busy: true,
      // force unhealthy by backdating via direct SQL is unavailable; use maxAge=0
    });
    const result = store.reclaimStaleRemoteLaunches({
      maxAgeSeconds: 0,
      hardMaxSeconds: 0,
      staleWorkerSeconds: 1,
    });
    assert.ok(result.reclaimed.some((r) => r.launchId === launch.id));
    assert.equal(store.getRemoteLaunch(launch.id).state, "failed");
    assert.equal(store.getWorkstream(launch.workstreamId).state, "ready");
    assert.equal(store.getWorkerHeartbeat("mac-1").busy, false);
  } finally {
    cleanup();
  }
});

test("a launch no worker claims is released after the hard max, not left leased forever", async () => {
  const { store, cleanup } = tempStore();
  try {
    approveOne(store);
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    await scheduler.tick({ holder: "test" });
    const [queued] = store.listRemoteLaunches({ state: "queued" });
    assert.equal(store.getWorkstream(queued.workstreamId).state, "leased");
    assert.deepEqual(store.reclaimStaleRemoteLaunches().reclaimed, [], "young queued launch is left alone");
    const result = store.reclaimStaleRemoteLaunches({ maxAgeSeconds: 0, hardMaxSeconds: 0 });
    assert.ok(result.reclaimed.some((r) => r.launchId === queued.id));
    assert.equal(store.getRemoteLaunch(queued.id).state, "failed");
    assert.equal(store.getWorkstream(queued.workstreamId).state, "ready");
  } finally {
    cleanup();
  }
});

test("re-planning keeps in-flight and launched rows by key (no FK error) and rewires edges", async () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "Replan", objective: "x" });
    const ws = (key, glob) => ({ key, role: "implementer", scopeGlobs: [glob] });
    store.proposePlan(epic.id, {
      objective: "serial",
      workstreams: [ws("A", "a/**"), ws("B", "b/**"), ws("C", "c/**")],
      dependencies: [{ from: "A", to: "B", condition: "merged" }],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    // A and C launch (history rows reference them); then C's launch fails back to ready.
    await createScheduler({ store, adapter: createMockAdapter(), execution: "remote" }).tick({ holder: "t" });
    const byKey = () => Object.fromEntries(store.listWorkstreams({ epicId: epic.id }).map((w) => [w.key, w]));
    const before = byKey();
    assert.equal(before.A.state, "leased");
    const cLaunch = store.listRemoteLaunches({ state: "queued" }).find((l) => l.workstreamId === before.C.id);
    store.failLaunch(cLaunch.correlationId, { code: "launch_failed" });
    assert.equal(byKey().C.state, "ready");
    store.bindWorkstreamGithub(before.B.id, { githubIssueRef: "o/r#3" });

    store.proposePlan(epic.id, {
      objective: "parallel",
      workstreams: [ws("A", "a/**"), ws("B", "b/**"), ws("D", "d/**")],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const after = byKey();
    assert.equal(after.A.id, before.A.id);
    assert.equal(after.A.state, "leased", "in-flight stream keeps running");
    assert.equal(after.B.id, before.B.id);
    assert.equal(after.B.state, "ready", "edge from A is gone");
    assert.equal(after.B.githubIssueRef, "o/r#3", "issue link survives the re-plan");
    assert.equal(after.D.state, "ready");
    assert.equal(after.C.state, "cancelled", "dropped stream with history is cancelled, not deleted");
  } finally {
    cleanup();
  }
});

test("terminal finish unlocks dependent workstreams", async () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "Chain", objective: "deps" });
    store.proposePlan(epic.id, {
      objective: "deps",
      workstreams: [
        { key: "A", role: "researcher", scopeGlobs: ["docs/**"] },
        { key: "B", role: "implementer", scopeGlobs: ["docs/**"] },
      ],
      dependencies: [{ from: "A", to: "B" }],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const byKey = Object.fromEntries(
      store.listWorkstreams({ epicId: epic.id }).map((w) => [w.key, w])
    );
    assert.equal(byKey.A.state, "ready");
    assert.equal(byKey.B.state, "blocked_dependency");

    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({
      store,
      adapter: createMockAdapter(),
      execution: "remote",
    });
    const tick = await scheduler.tick({ holder: "test" });
    assert.equal(tick.launched.length, 1);
    const launch = store.claimRemoteLaunch("mac-1");
    store.completeRemoteLaunch(
      launch.id,
      {
        ok: true,
        runRef: "run_a",
        sessionRef: "ses_a",
        model: "opencode-go/glm-5.3",
        state: "terminal",
      },
      { workerId: "mac-1" }
    );
    assert.equal(store.getWorkstream(byKey.A.id).state, "completed");
    assert.equal(store.getWorkstream(byKey.B.id).state, "ready");
  } finally {
    cleanup();
  }
});

test("claim is idempotent per worker and filtered by repo", () => {
  const { store, cleanup } = tempStore();
  try {
    const { epic, ws } = approveOne(store);
    const launch = store.enqueueRemoteLaunch({
      workstreamId: ws.id,
      epicId: epic.id,
      correlationId: "corr_repo_1",
      intent: { repo: "acme/widgets" },
    });
    assert.equal(store.claimRemoteLaunch("mac-a", { repos: ["acme/other"] }), null);
    const first = store.claimRemoteLaunch("mac-a", { repos: ["*/widgets"] });
    assert.equal(first.id, launch.id);
    // Lost-response retry returns the same launch instead of a second one.
    assert.equal(store.claimRemoteLaunch("mac-a", { repos: ["*/widgets"] }).id, launch.id);
    assert.equal(store.claimRemoteLaunch("mac-b"), null);
    assert.equal(store.isRemoteLaunchHeld(launch.id, "mac-a"), true);
    assert.equal(store.isRemoteLaunchHeld(launch.id, "mac-b"), false);
  } finally {
    cleanup();
  }
});

test("complete is fenced to the claim holder", async () => {
  const { store, cleanup } = tempStore();
  try {
    approveOne(store);
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    await scheduler.tick({ holder: "test" });
    const queued = store.listRemoteLaunches({ state: "queued" })[0];
    assert.throws(
      () => store.completeRemoteLaunch(queued.id, { ok: true, runRef: "r" }, { workerId: "mac-1" }),
      (e) => e.status === 409 && e.code === "launch_not_claimed"
    );
    const launch = store.claimRemoteLaunch("mac-1");
    assert.throws(
      () => store.completeRemoteLaunch(launch.id, { ok: true, runRef: "r" }, { workerId: "mac-2" }),
      (e) => e.status === 409 && e.code === "stale_worker"
    );
    const done = store.completeRemoteLaunch(
      launch.id,
      { ok: true, runRef: "r", state: "terminal" },
      { workerId: "mac-1" }
    );
    assert.equal(done.launch.state, "done");
    assert.equal(store.isRemoteLaunchHeld(launch.id, "mac-1"), false);
  } finally {
    cleanup();
  }
});

test("launch heartbeat renews lease; a silent launch is reclaimed while worker lives", async () => {
  const { store, cleanup } = tempStore();
  try {
    approveOne(store);
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    await scheduler.tick({ holder: "test" });
    const launch = store.claimRemoteLaunch("mac-1");
    const before = store.getWorkstream(launch.workstreamId).lease.expiresAt;
    assert.equal(store.heartbeatRemoteLaunch(launch.id, "mac-2"), false);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(store.heartbeatRemoteLaunch(launch.id, "mac-1"), true);
    assert.ok(store.getRemoteLaunch(launch.id).heartbeatAt);
    assert.ok(store.getWorkstream(launch.workstreamId).lease.expiresAt > before);
    // Worker heartbeat is fresh, but this launch stopped heartbeating.
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: true });
    const result = store.reclaimStaleRemoteLaunches({ staleWorkerSeconds: 0 });
    assert.ok(result.reclaimed.some((r) => r.launchId === launch.id));
    assert.equal(store.getWorkstream(launch.workstreamId).state, "ready");
  } finally {
    cleanup();
  }
});

test("launch without launch heartbeats is not reclaimed early (older workers)", async () => {
  const { store, cleanup } = tempStore();
  try {
    approveOne(store);
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    await scheduler.tick({ holder: "test" });
    const launch = store.claimRemoteLaunch("mac-1");
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: true });
    const result = store.reclaimStaleRemoteLaunches({ staleWorkerSeconds: 90 });
    assert.equal(result.reclaimed.length, 0);
    assert.equal(store.getRemoteLaunch(launch.id).state, "claimed");
  } finally {
    cleanup();
  }
});

test("a claim lasts as long as a full run, its checks and a fix run; an unclaimed launch still surfaces after 30 minutes", async () => {
  const { RUN_LIMIT_MS } = await import("../../../mac-worker/src/run-v2-launch.mjs");
  assert.equal(RUN_LIMIT_MS, 40 * 60_000);
  assert.ok(claimMaxSeconds({}) * 1000 >= 2 * RUN_LIMIT_MS + 20 * 60_000);
  assert.equal(claimMaxSeconds({ SEOS_V2_REMOTE_CLAIM_HARD_MAX_S: "5400" }), 5400);
  assert.equal(claimLimitMs("mac-1"), claimMaxSeconds() * 1000, "the doctor uses the same limit");
  const { store, cleanup } = tempStore();
  try {
    approveOne(store);
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    await scheduler.tick({ holder: "test" });
    const [queued] = store.listRemoteLaunches({ state: "queued" });
    const age = (column, minutes) =>
      store.db.prepare(`UPDATE remote_launches SET ${column} = ? WHERE id = ?`).run(new Date(Date.now() - minutes * 60_000).toISOString(), queued.id);
    age("created_at", 29);
    assert.deepEqual(store.reclaimStaleRemoteLaunches().reclaimed, []);

    store.claimRemoteLaunch("mac-1");
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: true });
    age("claimed_at", 100);
    store.heartbeatRemoteLaunch(queued.id, "mac-1");
    assert.deepEqual(store.reclaimStaleRemoteLaunches().reclaimed, [], "a long run that still reports is left alone");
    age("claimed_at", 121);
    assert.equal(store.reclaimStaleRemoteLaunches().reclaimed.length, 1);

    await scheduler.tick({ holder: "test" });
    const [again] = store.listRemoteLaunches({ state: "queued" });
    store.db.prepare("UPDATE remote_launches SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 31 * 60_000).toISOString(), again.id);
    assert.equal(store.reclaimStaleRemoteLaunches().reclaimed.length, 1, "nobody claimed it");
  } finally {
    cleanup();
  }
});

test("remote launch intent carries an id-suffixed branch", async () => {
  const { store, cleanup } = tempStore();
  try {
    const { ws } = approveOne(store);
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    await scheduler.tick({ holder: "test" });
    const launch = store.claimRemoteLaunch("mac-1");
    assert.equal(launch.intent.branch, `seos/A-${ws.id.slice(-8)}`);
  } finally {
    cleanup();
  }
});

test("reviewer takes no scope locks; overlapping implementer is reported scope_locked", async () => {
  const { store, cleanup } = tempStore();
  try {
    const scope = ["docs/**", "src/**"];
    // G lives in a second epic on the same repo: one plan can't hold overlapping parallel writers.
    for (const workstreams of [
      [{ key: "F", role: "implementer", scopeGlobs: scope }, { key: "I", role: "reviewer", scopeGlobs: scope }],
      [{ key: "G", role: "implementer", scopeGlobs: scope }],
    ]) {
      const epic = store.createEpic({ title: "Scopes", objective: "parallel review" });
      store.proposePlan(epic.id, { objective: "parallel review", workstreams, dependencies: [] });
      store.approvePlan(epic.id, { actor: "owner" });
    }
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    const tick = await scheduler.tick({ holder: "test" });
    const keys = tick.launched.map((l) => l.workstreamKey).sort();
    assert.deepEqual(keys, ["F", "I"]);
    const g = tick.deferred.find((d) => d.workstreamKey === "G");
    assert.equal(g?.code, "scope_locked");
  } finally {
    cleanup();
  }
});

test("a Claude 5-hour limit retries the stream on GPT-6.2 Sol", async () => {
  const { store, cleanup } = tempStore();
  const prevReviewer = process.env.SEOS_V2_REVIEWER_FALLBACK;
  const prevCodex = process.env.SEOS_V2_CODEX_FALLBACK;
  delete process.env.SEOS_V2_REVIEWER_FALLBACK;
  process.env.SEOS_V2_CODEX_FALLBACK = "claude";
  try {
    const epic = store.createEpic({ title: "Claude limit", objective: "review" });
    store.proposePlan(epic.id, {
      objective: "review",
      workstreams: [{ key: "K", role: "reviewer", tier: "complex", scopeGlobs: ["src/**"] }],
      dependencies: [],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    await scheduler.tick({ holder: "test" });
    const first = store.claimRemoteLaunch("mac-1");
    assert.equal(first.intent.provider, "Claude Pro");
    store.completeRemoteLaunch(
      first.id,
      { ok: false, code: "rate_limited", message: "You've hit your 5-hour limit · resets 12:50am" },
      { workerId: "mac-1" }
    );
    assert.equal(store.getWorkstream(first.workstreamId).state, "ready");
    await scheduler.tick({ holder: "test" });
    const second = store.claimRemoteLaunch("mac-1");
    assert.equal(second.intent.label, "GPT-6.2 Sol");
    assert.equal(second.intent.provider, "ChatGPT Plus");
    assert.equal(second.intent.fallbackFrom, "Sonnet 5.5");
  } finally {
    if (prevReviewer === undefined) delete process.env.SEOS_V2_REVIEWER_FALLBACK;
    else process.env.SEOS_V2_REVIEWER_FALLBACK = prevReviewer;
    if (prevCodex === undefined) delete process.env.SEOS_V2_CODEX_FALLBACK;
    else process.env.SEOS_V2_CODEX_FALLBACK = prevCodex;
    cleanup();
  }
});

test("a ChatGPT Plus usage limit parks the workstream waiting_quota", async () => {
  const { store, cleanup } = tempStore();
  try {
    approveOne(store);
    store.setModelMatrix({ revision: store.getModelMatrix().revision, overrides: { Coordinator: "GPT-6.2 Sol" } });
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    await scheduler.tick({ holder: "test" });
    const launch = store.claimRemoteLaunch("mac-1");
    store.completeRemoteLaunch(
      launch.id,
      {
        ok: false,
        code: "rate_limited",
        message: "You've hit your usage limit. Try again at 12:50 AM.",
      },
      { workerId: "mac-1" }
    );
    assert.equal(store.getRemoteLaunch(launch.id).state, "failed");
    assert.equal(store.getWorkstream(launch.workstreamId).state, "waiting_quota");
  } finally {
    cleanup();
  }
});

test("repeated launch failures park the workstream instead of retrying forever", async () => {
  const { store, cleanup } = tempStore();
  try {
    approveOne(store);
    store.upsertWorkerHeartbeat({ id: "mac-1", capabilities: ["v2-remote"], busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    const fail = async () => {
      await scheduler.tick({ holder: "test" });
      const launch = store.claimRemoteLaunch("mac-1");
      assert.ok(launch, "a launch is queued while the stream is ready");
      store.completeRemoteLaunch(launch.id, { ok: false, code: "launch_failed", message: "exited 1" }, { workerId: "mac-1" });
      return store.getWorkstream(launch.workstreamId);
    };
    assert.equal((await fail()).state, "ready");
    assert.equal((await fail()).state, "ready");
    const parked = await fail();
    assert.equal(parked.state, "waiting_human");
    await scheduler.tick({ holder: "test" });
    assert.equal(store.claimRemoteLaunch("mac-1"), null, "no relaunch once parked");

    // An owner resume starts a fresh streak: two more failures retry, the third re-parks.
    store.resumeWorkstream(parked.id, { actor: "owner" });
    assert.equal((await fail()).state, "ready");
    assert.equal((await fail()).state, "ready");
    assert.equal((await fail()).state, "waiting_human");

    // A steward resume does not reset the streak: the next failure re-parks.
    const prev = process.env.SEOS_V2_STEWARD_ACTORS;
    process.env.SEOS_V2_STEWARD_ACTORS = "agent:steward";
    try {
      store.resumeWorkstream(parked.id, { actor: "agent:steward", reason: "test" });
    } finally {
      if (prev === undefined) delete process.env.SEOS_V2_STEWARD_ACTORS;
      else process.env.SEOS_V2_STEWARD_ACTORS = prev;
    }
    assert.equal((await fail()).state, "waiting_human");
  } finally {
    cleanup();
  }
});

const failedGate = (status) => ({
  status,
  headSha: "a".repeat(40),
  results: [{ name: "test", command: "npm test", exitCode: status === "failed" ? 1 : 127, durationMs: 5, class: status === "failed" ? "defect" : "environment", tail: "AssertionError: expected 2" }],
});

test("P2 gate: failed checks record evidence once, retry with the failing output, and dispatch no reviewer", async () => {
  const { store, cleanup } = tempStore();
  try {
    const { ws } = approveOne(store);
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    await scheduler.tick({ holder: "test" });
    const launch = store.claimRemoteLaunch("mac-1");
    const result = { ok: false, code: "verification_failed", message: "test: checks fail", verification: failedGate("failed"), runRef: "run_1" };
    store.completeRemoteLaunch(launch.id, result, { workerId: "mac-1" });
    assert.equal(store.getWorkstream(ws.id).state, "ready", "returns to implementation, not to a reviewer");
    const v = store.latestVerification(ws.id);
    assert.equal(v.status, "failed");
    assert.equal(v.headSha, "a".repeat(40));
    // A retried complete for the same launch must not add a second evidence row.
    try {
      store.completeRemoteLaunch(launch.id, result, { workerId: "mac-1" });
    } catch {
      /* already completed */
    }
    assert.equal(store.listEventsByType("verification").length, 1);

    await scheduler.tick({ holder: "test" });
    const next = store.claimRemoteLaunch("mac-1");
    assert.match(next.intent.prompt, /FIXUP: the previous attempt's changes[\s\S]*npm test \(exit 1\)[\s\S]*AssertionError/);
  } finally {
    cleanup();
  }
});

test("P2 gate: environment failure parks for a human instead of another agent run", async () => {
  const { store, cleanup } = tempStore();
  try {
    const { ws } = approveOne(store);
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    await scheduler.tick({ holder: "test" });
    const launch = store.claimRemoteLaunch("mac-1");
    store.completeRemoteLaunch(launch.id, { ok: false, code: "verification_env", message: "test: environment problem", verification: failedGate("env_failed") }, { workerId: "mac-1" });
    assert.equal(store.getWorkstream(ws.id).state, "waiting_human");
    const m = store.engineeringIntelligence();
    assert.equal(m.verification.env_failed, 1);
    assert.ok(m.repeatReasons.some((r) => r.key === "environment"));
  } finally {
    cleanup();
  }
});

test("revert scan links reverted PRs to their streams once; revert rate unknown until scanned", async () => {
  const { store, cleanup } = tempStore();
  try {
    const { ws, epic } = approveOne(store);
    assert.equal(store.engineeringIntelligence().revertRate, null, "never scanned: unknown");
    store.bindWorkstreamGithub(ws.id, { prRef: "https://github.com/o/r/pull/12" });
    store.markMerged(ws.id, { actor: "owner" });
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const other = store.createEpic({ title: "B", objective: "b" });
    store.proposePlan(other.id, { objective: "b", workstreams: [{ key: "B", role: "implementer", scopeGlobs: ["b/**"] }], dependencies: [] });
    store.approvePlan(other.id, { actor: "owner" });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    await scheduler.tick({ holder: "test" });
    const launch = store.claimRemoteLaunch("mac-1");
    assert.equal(store.engineeringIntelligence().postMergeFixRate, null, "never scanned: unknown");
    const scan = { repo: "o/r", prNumbers: [12, 99], fixedPrNumbers: [12] };
    store.completeRemoteLaunch(launch.id, { ok: true, runRef: "r1", revertScan: scan }, { workerId: "mac-1" });
    assert.equal(store.listEventsByType("revert").length, 1, "only PRs SEOS opened");
    const m = store.engineeringIntelligence({ epicId: epic.id });
    assert.equal(m.revertRate, 1);
    assert.equal(m.postMergeFixRate, 1);
    assert.equal(store.listEventsByType("post_merge_fix").length, 1);
  } finally {
    cleanup();
  }
});

test("a scaffold whose packages already exist completes and unblocks its slices; other streams cannot claim it", async () => {
  const { store, cleanup } = tempStore();
  try {
    const epic = store.createEpic({ title: "Scaffold", objective: "existing packages" });
    store.proposePlan(epic.id, {
      objective: "existing packages",
      workstreams: [
        { key: "A", role: "implementer", deliverable: "scaffold", scaffolds: ["packages/x"], scopeGlobs: ["packages/x/**", ".github/**"] },
        { key: "B", role: "implementer", scopeGlobs: ["docs/b/**"] },
      ],
      dependencies: [{ from: "A", to: "B", condition: "merged" }],
    });
    store.approvePlan(epic.id, { actor: "owner" });
    const byKey = (k) => store.listWorkstreams({ epicId: epic.id }).find((w) => w.key === k);
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    await scheduler.tick({ holder: "test" });
    const launch = store.claimRemoteLaunch("mac-1");
    assert.equal(launch.intent.deliverable, "scaffold");
    store.completeRemoteLaunch(launch.id, { ok: false, code: "already_scaffolded", message: "packages/x already exist" }, { workerId: "mac-1" });
    assert.equal(byKey("A").state, "completed");
    assert.equal(byKey("B").state, "ready");

    // A non-scaffold stream reporting the same code just fails as before.
    await scheduler.tick({ holder: "test" });
    const next = store.claimRemoteLaunch("mac-1");
    assert.equal(next.workstreamId, byKey("B").id);
    store.completeRemoteLaunch(next.id, { ok: false, code: "already_scaffolded", message: "x" }, { workerId: "mac-1" });
    assert.equal(byKey("B").state, "ready");
  } finally {
    cleanup();
  }
});

test("a run that changed nothing: the retry is told so, and the park keeps the cause", async () => {
  const { store, cleanup } = tempStore();
  try {
    const { ws } = approveOne(store);
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    const next = async () => {
      await scheduler.tick({ holder: "test" });
      return store.claimRemoteLaunch("mac-1");
    };
    // The gate passes on an untouched checkout, so the empty run carries passing evidence too.
    const empty = { ok: false, code: "no_changes", message: "no files changed", verification: { status: "passed", headSha: "a".repeat(40), results: [] } };

    let launch = await next();
    assert.doesNotMatch(launch.intent.prompt, /RETRY:/, "a first launch has no note");
    store.completeRemoteLaunch(launch.id, empty, { workerId: "mac-1" });

    for (let i = 0; i < 2; i++) {
      launch = await next();
      assert.match(launch.intent.prompt, /RETRY: an earlier attempt at this task finished without changing any file/);
      assert.equal(launch.intent.repair, false, "an empty run is not a fix round");
      store.completeRemoteLaunch(launch.id, empty, { workerId: "mac-1" });
    }
    assert.equal(store.getWorkstream(ws.id).state, "waiting_human");
    const park = store.workstreamHistory(ws.id).filter((e) => e.type === "blocker").at(-1);
    assert.deepEqual([park.payload.code, park.payload.cause], ["launch_failures", "no_changes"]);
    const reasons = Object.fromEntries(store.engineeringIntelligence().repeatReasons.map((r) => [r.key, r.count]));
    assert.deepEqual(reasons, { no_change: 3 });

    store.resumeWorkstream(ws.id, { actor: "owner" });
    assert.match((await next()).intent.prompt, /RETRY:/, "the note survives an owner resume");
  } finally {
    cleanup();
  }
});
