import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createM1Router,
  isProcessAlive,
  killPid,
  tempDir,
  waitFor,
} from "../v2/fixtures/m1.mjs";
import {
  createPauseWatch,
  installPauseSupport,
  pausedResult,
  stopAgentProcesses,
} from "../../src/ws1-pause/index.mjs";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const stateOf = (response) =>
  response?.json?.workstream?.state ?? response?.json?.state;
const pausedEvent = (events, workstreamId) =>
  (events || []).find(
    (event) =>
      (!event.workstreamId || event.workstreamId === workstreamId) &&
      (event.type === "paused" || event.payload?.code === "paused")
  );

async function fixtureWithPause(t) {
  const fixture = await createM1Router(t);
  installPauseSupport(fixture.store);
  return fixture;
}

test(
  "AC-001: a paused running stream tells its worker to stop, rejects late completion, and resumes from its kept branch",
  async (t) => {
    const fixture = await fixtureWithPause(t);
    const seeded = await fixture.seed();
    const { ws, epicId } = seeded;
    const { launch, branch } = await fixture.queueRemoteLaunch(ws, {
      intent: { branch: "seos/A-kept" },
      runRef: "run_live_1",
    });
    assert.ok(launch.id);
    const bound = await fixture.call("POST", `/v1/workstreams/${ws.id}/github`, {
      branch: "seos/A-kept",
    });
    assert.equal(bound.status, 200);

    for (const actor of ["agent:bot", "agent:steward"]) {
      const denied = await fixture.call("POST", `/v1/workstreams/${ws.id}/pause`, {
        actor,
        reason: "agent must not pause",
      });
      assert.equal(denied.status, 403);
      assert.equal(denied.json.code, "E08");
    }
    const stillRunning = await fixture.call(
      "GET",
      `/v1/workstreams?epicId=${epicId}`
    );
    assert.equal(
      stillRunning.json.workstreams.find((w) => w.id === ws.id)?.state,
      "running"
    );

    const heldBefore = await fixture.call("POST", "/v1/workers/v2/heartbeat", {
      id: "mac-m1-test",
      launchId: launch.id,
    });
    assert.equal(heldBefore.status, 200);
    assert.equal(heldBefore.json.launchHeld, true);

    const paused = await fixture.call("POST", `/v1/workstreams/${ws.id}/pause`, {
      actor: "owner",
      reason: "hold while I inspect",
    });
    assert.equal(paused.status, 200);
    assert.equal(stateOf(paused), "waiting_human");
    const timeline = await fixture.call("GET", `/v1/epics/${epicId}/timeline`);
    const pausedEv = pausedEvent(timeline.json.events, ws.id);
    assert.ok(pausedEv, "pause must record a paused event");
    assert.equal(pausedEv.payload.actor, "owner");
    assert.match(String(pausedEv.payload.summary || ""), /hold while I inspect/);
    const pausedSequence = pausedEv.sequence;

    const heldAfter = await fixture.call("POST", "/v1/workers/v2/heartbeat", {
      id: "mac-m1-test",
      launchId: launch.id,
    });
    assert.equal(heldAfter.status, 200);
    assert.equal(
      heldAfter.json.launchHeld,
      false,
      "the worker heartbeat must say the launch is no longer held"
    );

    const otherWorker = await fixture.call("POST", "/v1/workers/v2/heartbeat", {
      id: "mac-someone-else",
      launchId: launch.id,
    });
    assert.equal(otherWorker.json.launchHeld, false);

    const late = await fixture.call(
      "POST",
      `/v1/workers/v2/launches/${encodeURIComponent(launch.id)}/complete`,
      {
        workerId: "mac-m1-test",
        result: {
          ok: true,
          runRef: "run_late",
          sessionRef: "ses_late",
          branch: "seos/A-kept",
          prRef: "https://github.com/acme/widgets/pull/99",
          state: "terminal",
        },
      }
    );
    assert.ok(late.status < 500, JSON.stringify(late.json));

    const afterLate = await fixture.call(
      "GET",
      `/v1/workstreams?epicId=${epicId}`
    );
    const row = afterLate.json.workstreams.find((w) => w.id === ws.id);
    assert.equal(
      row.state,
      "waiting_human",
      "a late completion must not complete a paused stream"
    );
    assert.notEqual(row.prRef, "https://github.com/acme/widgets/pull/99");
    const afterTimeline = await fixture.call(
      "GET",
      `/v1/epics/${epicId}/timeline`
    );
    assert.equal(
      afterTimeline.json.events.some(
        (event) =>
          event.workstreamId === ws.id &&
          event.type === "completed" &&
          event.sequence > pausedSequence
      ),
      false,
      "no completed event may be recorded for a paused stream"
    );
    const launchAfterLate = await fixture.call(
      "GET",
      `/v1/remote-launches?workstreamId=${encodeURIComponent(ws.id)}`
    );
    assert.notEqual(
      launchAfterLate.json.launches.find((l) => l.id === launch.id)?.state,
      "done"
    );

    const afterPauseLocks = fixture.store.listScopeLocks({ epicId }).locks;
    assert.equal(
      afterPauseLocks.some((lock) => lock.workstreamId === ws.id && lock.glob === "src/**"),
      true,
      "a paused stream keeps its scope lock while waiting for a human"
    );

    const resumed = await fixture.call("POST", `/v1/workstreams/${ws.id}/resume`, {
      actor: "owner",
      reason: "continue from the kept branch",
    });
    assert.equal(resumed.status, 200);
    assert.equal(stateOf(resumed), "ready");
    const restoredRow = (
      await fixture.call("GET", `/v1/workstreams?epicId=${epicId}`)
    ).json.workstreams.find((w) => w.id === ws.id);
    assert.equal(restoredRow.branch, branch);
    assert.deepEqual(restoredRow.scopeGlobs, ws.scopeGlobs);

    const reClaimed = await fixture.call(
      "POST",
      `/v1/workstreams/${ws.id}/claim`,
      { holder: "resume-test" }
    );
    assert.equal(reClaimed.status, 200, JSON.stringify(reClaimed.json));
    assert.ok(reClaimed.json.leaseId, "resumed stream must be claimable with its retained locks");

    const doubleClaim = await fixture.call(
      "POST",
      `/v1/workstreams/${ws.id}/claim`,
      { holder: "resume-test-2" }
    );
    assert.equal(doubleClaim.status, 409);
    assert.equal(
      fixture.store
        .listScopeLocks({ epicId })
        .locks.some((lock) => lock.workstreamId === ws.id && lock.glob === "src/**"),
      true,
      "a failed re-claim must roll back the retained lock cleanup"
    );
  }
);

test("WS1: pause refuses agents, missing streams, and non-pausable states", async (t) => {
  const fixture = await fixtureWithPause(t);
  const seeded = await fixture.seed();
  const { ws } = seeded;

  for (const actor of ["agent:bot", "Agent:Steward", "agent:owner"]) {
    const denied = await fixture.call("POST", `/v1/workstreams/${ws.id}/pause`, {
      actor,
      reason: "nope",
    });
    assert.equal(denied.status, 403, `${actor}: ${JSON.stringify(denied.json)}`);
    assert.equal(denied.json.code, "E08");
  }
  assert.equal(
    (await fixture.store.getWorkstream(ws.id)).state,
    "ready",
    "refused pause must not change state"
  );

  const missing = await fixture.call("POST", "/v1/workstreams/ws_missing/pause", {
    actor: "owner",
    reason: "missing",
  });
  assert.equal(missing.status, 404);

  assert.equal(
    (
      await fixture.call("POST", `/v1/workstreams/${ws.id}/cancel`, {
        actor: "owner",
        reason: "cancelled",
      })
    ).status,
    200
  );
  const fromCancelled = await fixture.call(
    "POST",
    `/v1/workstreams/${ws.id}/pause`,
    { actor: "owner", reason: "too late" }
  );
  assert.equal(fromCancelled.status, 409);
});

test("WS1: pausing releases queued launches so no worker can claim them", async (t) => {
  const fixture = await fixtureWithPause(t);
  const seeded = await fixture.seed();
  const { ws, epicId } = seeded;
  await fixture.call("POST", "/v1/workers/v2/heartbeat", {
    id: "mac-queued",
    capabilities: ["v2-remote"],
    busy: false,
  });
  const claim = fixture.store.claimWorkstream(ws.id, { holder: "mac-queued" });
  const launch = fixture.store.enqueueRemoteLaunch({
    workstreamId: ws.id,
    epicId,
    correlationId: claim.correlationId,
    leaseId: claim.leaseId,
    attemptId: claim.attemptId,
    intent: {
      repo: "acme/widgets",
      role: "implementer",
      workstreamId: ws.id,
      workstreamKey: ws.key,
      branch: "seos/queued",
      scopeGlobs: ws.scopeGlobs,
      prompt: "queued task",
    },
  });
  assert.equal(fixture.store.getRemoteLaunch(launch.id).state, "queued");

  const paused = await fixture.call("POST", `/v1/workstreams/${ws.id}/pause`, {
    actor: "owner",
    reason: "hold before claim",
  });
  assert.equal(paused.status, 200);
  assert.equal(stateOf(paused), "waiting_human");
  const released = fixture.store.getRemoteLaunch(launch.id);
  assert.equal(released.state, "failed");
  assert.equal(released.result.code, "paused");
  assert.match(String(released.result.message), /hold before claim/);

  const claimed = await fixture.call("POST", "/v1/workers/v2/claim", {
    workerId: "mac-queued",
    capabilities: ["v2-remote"],
    repos: ["acme/widgets"],
  });
  assert.equal(claimed.status, 204, "paused launch must not be claimable");
  const timeline = await fixture.call("GET", `/v1/epics/${epicId}/timeline`);
  const ev = pausedEvent(timeline.json.events, ws.id);
  assert.ok(ev);
  assert.equal(ev.payload.actor, "owner");
  assert.match(String(ev.payload.summary), /hold before claim/);
});

test("WS1: worker heartbeat false kills the agent process tree and keeps the worktree", async (t) => {
  const dir = tempDir(t, "seos-ws1-proc-");
  const grandchildPidFile = join(dir, "grandchild.pid");
  const readyFile = join(dir, "ready");
  const script = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.argv[1], String(child.pid));
writeFileSync(process.argv[2], "ready");
setInterval(() => {}, 1000);
`;
  const parent = spawn(process.execPath, ["-e", script, grandchildPidFile, readyFile], {
    stdio: "ignore",
  });
  t.after(() => {
    try {
      parent.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    if (existsSync(grandchildPidFile)) {
      const pid = Number(readFileSync(grandchildPidFile, "utf8").trim());
      if (isProcessAlive(pid)) killPid(pid);
    }
  });
  await waitFor(() => existsSync(readyFile) && existsSync(grandchildPidFile), {
    timeoutMs: 5_000,
    message: "fake agent tree did not start",
  });
  const parentPid = parent.pid;
  const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
  assert.equal(isProcessAlive(parentPid), true);
  assert.equal(isProcessAlive(grandchildPid), true);

  const seen = [];
  const watch = createPauseWatch({ ppid: process.pid, onPause: (id) => seen.push(id) });
  watch.begin("rl_pause_1");
  assert.equal(watch.observe({ launchHeld: true }), false, "held reply must not stop the run");
  assert.equal(watch.observe({}), false, "a reply without launchHeld must not stop the run");
  assert.equal(isProcessAlive(parentPid), true);
  assert.equal(watch.isPaused("rl_pause_1"), false);

  const stopped = performance.now();
  assert.equal(watch.observe({ launchHeld: false }), true);
  await waitFor(
    () => !isProcessAlive(parentPid) && !isProcessAlive(grandchildPid),
    { timeoutMs: 1_000, intervalMs: 10, message: "paused agent tree was not terminated" }
  );
  assert.ok(performance.now() - stopped < 1_000);
  assert.equal(watch.observe({ launchHeld: false }), false, "observe is idempotent per launch");
  assert.deepEqual(seen, ["rl_pause_1"]);
  assert.equal(watch.isPaused("rl_pause_1"), true);
  assert.equal(watch.shouldKeepWorktree("rl_pause_1"), true);
  assert.equal(watch.shouldPush("rl_pause_1"), false);

  const result = pausedResult({ worktree: "/tmp/wt", runRef: "run_1" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "paused");
  assert.equal(result.keepWorktree, true);
  assert.equal(result.worktree, "/tmp/wt");
  assert.equal(result.runRef, "run_1");

  watch.end("rl_pause_1");
  watch.begin("rl_next");
  assert.equal(watch.observe({ launchHeld: true }), false);
  assert.equal(watch.isPaused("rl_next"), false);
  assert.equal(watch.isPaused("rl_pause_1"), true, "paused launch stays recorded");
});

test("WS1: stopAgentProcesses is a safe no-op when there are no child processes", () => {
  assert.deepEqual(stopAgentProcesses(process.pid), []);
});

test("WS1: installPauseSupport is idempotent and keeps the same store", async (t) => {
  const fixture = await fixtureWithPause(t);
  const installed = fixture.store.pauseWorkstream;
  assert.equal(installPauseSupport(fixture.store), fixture.store);
  assert.equal(fixture.store.pauseWorkstream, installed);
});
