import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { createScheduler } from "@seos/core/scheduler";
import { createMockAdapter } from "@seos/adapter-mock";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "seos-login-"));
  const store = createV2Store(join(dir, "login.sqlite"), { orgId: "org_login" });
  const prevCodex = process.env.SEOS_V2_CODEX_FALLBACK;
  process.env.SEOS_V2_CODEX_FALLBACK = "claude";
  const epic = store.createEpic({ title: "Login", objective: "review" });
  store.proposePlan(epic.id, {
    objective: "review",
    workstreams: [{ key: "K", role: "reviewer", tier: "complex", scopeGlobs: ["src/**"] }],
    dependencies: [],
  });
  store.approvePlan(epic.id, { actor: "owner" });
  store.upsertWorkerHeartbeat({ id: "mac-1", busy: false, meta: { hostname: "studio" } });
  store.upsertWorkerHeartbeat({ id: "mac-2", busy: false, meta: { hostname: "air" } });
  const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
  return {
    store,
    scheduler,
    cleanup: () => {
      if (prevCodex === undefined) delete process.env.SEOS_V2_CODEX_FALLBACK;
      else process.env.SEOS_V2_CODEX_FALLBACK = prevCodex;
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const NOT_LOGGED_IN = { ok: false, code: "auth_required", message: "Not logged in · Please run /login" };

test("claude login: a lapsed login requeues the launch without counting a failure", async () => {
  const { store, scheduler, cleanup } = setup();
  try {
    for (let i = 0; i < 4; i++) {
      await scheduler.tick({ holder: "test" });
      const launch = store.claimRemoteLaunch("mac-1") || store.claimRemoteLaunch("mac-2");
      assert.ok(launch, `launch ${i} queued`);
      store.completeRemoteLaunch(launch.id, NOT_LOGGED_IN, { workerId: launch.claimedBy });
      // Clear so both workers stay eligible; the streak must still not park the stream.
      store.clearClaudeLogin("mac-1", { actor: "owner" });
      store.clearClaudeLogin("mac-2", { actor: "owner" });
      const ws = store.getWorkstream(launch.workstreamId);
      assert.equal(ws.state, "ready", "never parked for the owner");
    }
    const blockers = store
      .getTimeline(store.listEpics()[0].id)
      .filter((e) => e.type === "blocker")
      .map((e) => e.payload.code);
    assert.ok(blockers.length >= 4);
    assert.ok(blockers.every((c) => c === "claude_login"));
  } finally {
    cleanup();
  }
});

test("claude login: the worker skips Claude launches and shows in Needs you until fixed", async () => {
  const { store, scheduler, cleanup } = setup();
  try {
    await scheduler.tick({ holder: "test" });
    const first = store.claimRemoteLaunch("mac-1");
    assert.equal(first.intent.provider, "Claude Pro");
    store.completeRemoteLaunch(first.id, NOT_LOGGED_IN, { workerId: "mac-1" });

    const login = store.listNeedsYou().items.find((i) => i.kind === "login");
    assert.equal(login.workerId, "mac-1");
    assert.match(login.title, /studio/);
    assert.equal(store.listWorkerHeartbeats().find((w) => w.id === "mac-1").claudeLogin.needed, true);

    await scheduler.tick({ holder: "test" });
    assert.equal(store.claimRemoteLaunch("mac-1"), null, "mac-1 takes no Claude launch");
    const other = store.claimRemoteLaunch("mac-2");
    assert.ok(other, "another worker still can");

    // A Claude run that succeeds on a worker clears its warning.
    store.markClaudeLoginNeeded("mac-2", { message: "test" });
    store.completeRemoteLaunch(other.id, { ok: true, runRef: "run_1", state: "terminal" }, { workerId: "mac-2" });
    assert.equal(store.claudeLoginState("mac-2"), null);

    assert.throws(() => store.clearClaudeLogin("mac-1", { actor: "agent:steward" }), /only the owner/);
    store.clearClaudeLogin("mac-1", { actor: "owner" });
    assert.equal(store.listNeedsYou().items.some((i) => i.kind === "login"), false);
  } finally {
    cleanup();
  }
});

test("claude login: Log in on Mac is delivered to the worker once", () => {
  const { store, cleanup } = setup();
  try {
    assert.throws(() => store.requestClaudeLogin("mac-1", { actor: "agent:steward" }), /only the owner/);
    assert.throws(() => store.requestClaudeLogin("nope", { actor: "owner" }), /worker not found/);
    const { command } = store.requestClaudeLogin("mac-1", { actor: "owner" });
    assert.equal(command.kind, "claude_login");
    assert.equal(store.takeWorkerCommand("mac-2"), null);
    assert.equal(store.takeWorkerCommand("mac-1").id, command.id);
    assert.equal(store.takeWorkerCommand("mac-1"), null, "delivered once");
  } finally {
    cleanup();
  }
});
