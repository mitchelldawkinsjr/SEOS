import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fork } from "node:child_process";
import { createPauseWatch, stopLaunchGroup } from "../../src/ws1-pause/worker.mjs";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import {
  DEFAULT_WORKER_ID,
  createGitRepoWithOrigin,
  createM1Router,
  isProcessAlive,
  readAuditLog,
  runGit,
  sleep,
  startM1Server,
  startM1Worker,
  tempDir,
  waitFor,
  withEnv,
  writeFakeGh,
  writeFakeOpencode,
} from "./fixtures/m1.mjs";

const stateOf = (response) => response?.json?.workstream?.state ?? response?.json?.state;
const pausedEvent = (events, workstreamId) =>
  (events || []).find(
    (event) =>
      (!event.workstreamId || event.workstreamId === workstreamId) &&
      (event.type === "paused" || event.payload?.code === "paused")
  );
const restoreAuditRows = (store, workstreamId) =>
  readAuditLog(store).filter(
    (row) =>
      /restore/i.test(String(row.action || "")) &&
      (!workstreamId || JSON.stringify(row.details || {}).includes(workstreamId))
  );

test(
  "AC-001: pausing a running stream ends its agent within one heartbeat, pushes nothing, and resume continues from the kept branch",
  async (t) => {
    const repo = createGitRepoWithOrigin(t, { repoFullName: "acme/widgets" });
    const agentBinDir = tempDir(t, "seos-m1-bin-");
    const fakeBin = writeFakeOpencode(agentBinDir);
    const fakeGhDir = writeFakeGh(tempDir(t, "seos-m1-gh-"));
    const worktreeRoot = tempDir(t, "seos-m1-worktrees-");
    const stateDir = tempDir(t, "seos-m1-state-");
    const pidFile = join(stateDir, "agent.pid");
    const readyFile = join(stateDir, "agent.ready");
    const counterFile = join(stateDir, "agent.count");
    const heartbeatMs = 1000;
    const schedulingToleranceMs = 150;
    const server = await startM1Server(t);

    const created = await server.request("POST", "/v1/epics", {
      title: "Pause stops the agent",
      objective: "### M1 — Pause\n- [ ] Stop the agent",
      repoFullName: repo.repoFullName,
    });
    assert.equal(created.status, 201);
    const epicId = created.json.epic.id;

    const planned = await server.request("POST", `/v1/epics/${epicId}/plan`, {
      plan: {
        objective: "### M1 — Pause\n- [ ] Stop the agent",
        workstreams: [
          { key: "A", title: "Pause stream", role: "implementer", scopeGlobs: ["src/**"] },
        ],
        dependencies: [],
      },
    });
    assert.equal(planned.status, 200);
    assert.equal(
      (await server.request("POST", `/v1/epics/${epicId}/approve`, { actor: "owner" })).status,
      200
    );

    const workstreams = await server.request(
      "GET",
      `/v1/workstreams?epicId=${encodeURIComponent(epicId)}`
    );
    const ws = workstreams.json.workstreams.find((w) => w.key === "A");
    assert.ok(ws?.id);

    // Observe the real launch heartbeat responses without changing their contents.
    const heartbeats = [];
    const proxy = createServer(async (req, res) => {
      try {
        const receivedAt = performance.now();
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const response = await fetch(`${server.url}${req.url}`, {
          method: req.method,
          headers: { authorization: req.headers.authorization, "content-type": "application/json" },
          body: body.length ? body : undefined,
        });
        const payload = await response.text();
        if (req.url === "/v1/workers/v2/heartbeat" && JSON.parse(body).launchId) {
          heartbeats.push({ receivedAt, at: performance.now(), held: JSON.parse(payload).launchHeld });
        }
        res.writeHead(response.status, { "content-type": "application/json" });
        res.end(payload);
      } catch (error) {
        res.writeHead(502);
        res.end(String(error));
      }
    });
    await new Promise((resolve, reject) => {
      proxy.once("error", reject);
      proxy.listen(0, "127.0.0.1", resolve);
    });
    t.after(() => { proxy.closeAllConnections(); proxy.close(); });

    const worker = await startM1Worker(t, {
      url: `http://127.0.0.1:${proxy.address().port}`,
      repoFullName: repo.repoFullName,
      repoPath: repo.repo,
      worktreeRoot,
      fakeBin,
      fakeGhDir,
      env: { SEOS_HEARTBEAT_MS: String(heartbeatMs) },
      agentEnv: {
        FAKE_AGENT_PID_FILE: pidFile,
        FAKE_AGENT_READY_FILE: readyFile,
        FAKE_AGENT_COUNTER_FILE: counterFile,
        FAKE_AGENT_HANG_RUNS: "1",
      },
    });

    await waitFor(
      async () => {
        const res = await server.request("GET", "/v1/workers/v2");
        return (res.json.workers || []).some((w) => w.id === worker.workerId);
      },
      { timeoutMs: 10_000, message: "worker did not register" }
    );

    const tick = await server.request("POST", "/v1/scheduler/tick", { holder: "m1-pause" });
    assert.equal(tick.status, 200);
    assert.equal(tick.json.launched?.length, 1, JSON.stringify(tick.json));

    await waitFor(() => existsSync(readyFile) && existsSync(pidFile), {
      timeoutMs: 15_000,
      message: "fake agent did not start",
    });
    const agentPid = Number(readFileSync(pidFile, "utf8").trim());
    assert.equal(isProcessAlive(agentPid), true, "agent process should be running before pause");

    const launches = await server.request(
      "GET",
      `/v1/remote-launches?workstreamId=${encodeURIComponent(ws.id)}`
    );
    const launch = launches.json.launches?.[0];
    assert.ok(launch?.id);
    const branch = launch.intent?.branch;
    assert.ok(branch, "launch must carry the branch to continue");
    const branchExists = () => {
      try {
        runGit(repo.origin, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(branchExists(), false, "the agent must not have pushed before pause");

    const unauthorized = await server.request(
      "POST", `/v1/workstreams/${ws.id}/pause`,
      { actor: "owner", reason: "substituted credentials" }, { token: "invalid" }
    );
    assert.equal(unauthorized.status, 401);
    assert.equal(isProcessAlive(agentPid), true);
    const pauseStarted = performance.now();
    const paused = await server.request(
      "POST",
      `/v1/workstreams/${ws.id}/pause`,
      { actor: "owner", reason: "hold while I review" }
    );
    assert.equal(paused.status, 200);
    assert.equal(stateOf(paused), "waiting_human");

    const pauseAcknowledged = performance.now();
    const deadline = pauseStarted + heartbeatMs + schedulingToleranceMs;
    const firstHeartbeat = () => heartbeats.find((hb) =>
      hb.receivedAt >= pauseAcknowledged || (hb.at >= pauseStarted && hb.held === false)
    );
    await waitFor(() => !isProcessAlive(agentPid), {
      timeoutMs: Math.max(0, deadline - performance.now()),
      intervalMs: 10,
      message: "the agent process was not stopped within one heartbeat",
    });
    const stoppedAt = performance.now();
    assert.equal(firstHeartbeat()?.held, false, "first post-pause launch heartbeat must revoke the launch");
    assert.ok(stoppedAt <= deadline, "agent must exit within one heartbeat of pause");
    assert.ok(stoppedAt <= firstHeartbeat().at + schedulingToleranceMs,
      "agent must exit after the first lost-launch heartbeat, before the next heartbeat");

    const timeline = await server.request("GET", `/v1/epics/${epicId}/timeline`);
    const pausedEv = pausedEvent(timeline.json.events, ws.id);
    assert.ok(pausedEv, "pause must leave a paused event on the timeline");
    assert.equal(pausedEv.payload?.actor, "owner");
    assert.match(String(pausedEv.payload?.summary || ""), /hold while I review/);

    await waitFor(
      async () => {
        const res = await server.request("GET", "/v1/workers/v2");
        const row = (res.json.workers || []).find((w) => w.id === worker.workerId);
        return row && row.busy === false;
      },
      { timeoutMs: 5_000, message: "worker did not become idle after stopping the agent" }
    );
    await sleep(heartbeatMs);
    assert.equal(branchExists(), false, "nothing may be pushed after the pause");
    const afterPause = await server.request(
      "GET",
      `/v1/workstreams?epicId=${encodeURIComponent(epicId)}`
    );
    assert.equal(
      afterPause.json.workstreams.find((w) => w.id === ws.id)?.state,
      "waiting_human",
      "the paused stream must stay waiting_human after the worker notices the pause"
    );

    const worktree = join(
      worktreeRoot,
      basename(repo.repo),
      branch.replace(/[^\w.-]+/g, "-")
    );
    assert.equal(existsSync(worktree), true, "the paused run must keep its worktree");
    assert.equal(existsSync(join(worktree, "agent-work-1.txt")), true);
    assert.match(runGit(worktree, ["log", "--format=%s"]), /agent work 1/);

    const resumed = await server.request(
      "POST",
      `/v1/workstreams/${ws.id}/resume`,
      { actor: "owner", reason: "continue from kept branch" }
    );
    assert.equal(resumed.status, 200);
    assert.equal(stateOf(resumed), "ready");

    const resumeTick = await server.request("POST", "/v1/scheduler/tick", {
      holder: "m1-resume",
    });
    assert.equal(resumeTick.status, 200);
    assert.equal(resumeTick.json.launched?.length, 1, JSON.stringify(resumeTick.json));

    await waitFor(
      () => Number(existsSync(counterFile) ? readFileSync(counterFile, "utf8") : 0) >= 2 && branchExists(),
      { timeoutMs: 20_000, message: "resumed run did not finish and push the kept branch" }
    );
    assert.match(
      runGit(repo.origin, ["show", `${branch}:agent-work-1.txt`]),
      /work 1/,
      "the resumed branch must include the pre-pause commit"
    );
    assert.match(
      runGit(repo.origin, ["show", `${branch}:agent-work-2.txt`]),
      /work 2/,
      "the resumed run must add its work on the kept branch"
    );
    const log = runGit(repo.origin, ["log", "--format=%s", `refs/heads/${branch}`]);
    assert.match(log, /agent work 1/);
    assert.match(log, /agent work 2/);
  }
);

test(
  "AC-001: a paused running stream tells its worker to stop, rejects late completion, and resumes from its kept branch",
  async (t) => {
    const fixture = await createM1Router(t);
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
    const stillRunning = await fixture.call("GET", `/v1/workstreams?epicId=${epicId}`);
    assert.equal(stillRunning.json.workstreams.find((w) => w.id === ws.id)?.state, "running");

    const heldBefore = await fixture.call("POST", "/v1/workers/v2/heartbeat", {
      id: DEFAULT_WORKER_ID,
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
    const pausedSequence = pausedEv.sequence;

    const heldAfter = await fixture.call("POST", "/v1/workers/v2/heartbeat", {
      id: DEFAULT_WORKER_ID,
      launchId: launch.id,
    });
    assert.equal(heldAfter.status, 200);
    assert.equal(heldAfter.json.launchHeld, false, "the worker heartbeat must say the launch is no longer held");

    const otherWorker = await fixture.call("POST", "/v1/workers/v2/heartbeat", {
      id: "mac-someone-else",
      launchId: launch.id,
    });
    assert.equal(otherWorker.json.launchHeld, false);

    const late = await fixture.call(
      "POST",
      `/v1/workers/v2/launches/${encodeURIComponent(launch.id)}/complete`,
      {
        workerId: DEFAULT_WORKER_ID,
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

    const afterLate = await fixture.call("GET", `/v1/workstreams?epicId=${epicId}`);
    const row = afterLate.json.workstreams.find((w) => w.id === ws.id);
    assert.equal(row.state, "waiting_human", "a late completion must not complete a paused stream");
    assert.notEqual(row.prRef, "https://github.com/acme/widgets/pull/99");
    const afterTimeline = await fixture.call("GET", `/v1/epics/${epicId}/timeline`);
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
    const launchAfterLate = await fixture.call("GET", `/v1/remote-launches?workstreamId=${encodeURIComponent(ws.id)}`);
    assert.notEqual(launchAfterLate.json.launches.find((l) => l.id === launch.id)?.state, "done");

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
  }
);

test.skip(
  "AC-001: the owner can Restore a cancelled stream to waiting_human, with actor and reason audited, then resume it",
  async (t) => {
    const fixture = await createM1Router(t);
    const seeded = await fixture.seed();
    const { ws, epicId } = seeded;
    await fixture.call("POST", `/v1/workstreams/${ws.id}/github`, { branch: "seos/A-keep" });

    const cancelled = await fixture.call("POST", `/v1/workstreams/${ws.id}/cancel`, {
      actor: "owner",
      reason: "cancelled by mistake",
    });
    assert.equal(cancelled.status, 200);
    assert.equal(stateOf(cancelled), "cancelled");

    const reason = "restore because this was cancelled by mistake";
    const restored = await fixture.call("POST", `/v1/workstreams/${ws.id}/restore`, {
      actor: "owner",
      reason,
    });
    assert.equal(restored.status, 200, JSON.stringify(restored.json));
    assert.equal(stateOf(restored), "waiting_human");

    const rows = (await fixture.call("GET", `/v1/workstreams?epicId=${epicId}`)).json.workstreams;
    const row = rows.find((w) => w.id === ws.id);
    assert.equal(row.state, "waiting_human");
    assert.equal(row.branch, "seos/A-keep");
    assert.deepEqual(row.scopeGlobs, ws.scopeGlobs);

    const audit = restoreAuditRows(fixture.store, ws.id);
    assert.equal(audit.length, 1, "restore must write exactly one audit entry");
    assert.equal(audit[0].actor, "owner");
    assert.match(String(audit[0].action), /restore/i);
    const details = JSON.stringify(audit[0].details);
    assert.ok(details.includes(reason), `audit details must record why: ${details}`);
    assert.ok(details.includes(ws.id), `audit details must name the stream: ${details}`);

    const resumed = await fixture.call("POST", `/v1/workstreams/${ws.id}/resume`, {
      actor: "owner",
      reason: "continue after restore",
    });
    assert.equal(resumed.status, 200);
    assert.equal(stateOf(resumed), "ready");
    const claimed = await fixture.call("POST", `/v1/workstreams/${ws.id}/claim`, {
      holder: "restore-test",
    });
    assert.equal(claimed.status, 200);
    assert.ok(claimed.json.leaseId, "restored + resumed stream must be claimable");
  }
);

test.skip(
  "AC-001: Restore is owner-only: agents and stewards get E08, missing reason is refused, and nothing changes",
  async (t) => {
    const fixture = await createM1Router(t);
    const seeded = await fixture.seed();
    const { ws, epicId } = seeded;
    const cancelled = await fixture.call("POST", `/v1/workstreams/${ws.id}/cancel`, {
      actor: "owner",
      reason: "cancel before restore tests",
    });
    assert.equal(cancelled.status, 200);

    await withEnv({ SEOS_V2_STEWARD_ACTORS: "agent:steward" }, async () => {
      for (const actor of ["agent:bot", "agent:steward", "Agent:Steward", "agent:owner"]) {
        const denied = await fixture.call("POST", `/v1/workstreams/${ws.id}/restore`, {
          actor,
          reason: "agent attempt",
        });
        assert.equal(denied.status, 403, `${actor} must be refused: ${JSON.stringify(denied.json)}`);
        assert.equal(denied.json.code, "E08");
      }
    });

    for (const body of [
      { actor: "owner" },
      { actor: "owner", reason: "" },
      { actor: "owner", reason: "   " },
    ]) {
      const missingReason = await fixture.call("POST", `/v1/workstreams/${ws.id}/restore`, body);
      assert.equal(missingReason.status, 400, JSON.stringify(missingReason.json));
    }

    const row = (
      await fixture.call("GET", `/v1/workstreams?epicId=${epicId}`)
    ).json.workstreams.find((w) => w.id === ws.id);
    assert.equal(row.state, "cancelled");
    assert.equal(restoreAuditRows(fixture.store, ws.id).length, 0);
  }
);

test.skip(
  "AC-001: Restore refuses non-cancelled streams, cross-tenant ids, and duplicate/concurrent retries without duplicate audit",
  async (t) => {
    const fixture = await createM1Router(t);
    const seeded = await fixture.seed({
      workstreams: [
        { key: "A", title: "A", role: "implementer", scopeGlobs: ["src/a/**"] },
        { key: "B", title: "B", role: "implementer", scopeGlobs: ["src/b/**"] },
        { key: "C", title: "C", role: "implementer", scopeGlobs: ["src/c/**"] },
      ],
    });
    const { byKey, epicId } = seeded;
    const cancel = (id, reason) =>
      fixture.call("POST", `/v1/workstreams/${id}/cancel`, { actor: "owner", reason });
    assert.equal((await cancel(byKey.A.id, "cancel A")).status, 200);
    assert.equal((await cancel(byKey.C.id, "cancel C")).status, 200);

    const wrongState = await fixture.call("POST", `/v1/workstreams/${byKey.B.id}/restore`, {
      actor: "owner",
      reason: "B is still ready",
    });
    assert.equal(wrongState.status, 409);
    const afterWrong = (
      await fixture.call("GET", `/v1/workstreams?epicId=${epicId}`)
    ).json.workstreams;
    assert.equal(afterWrong.find((w) => w.id === byKey.B.id)?.state, "ready");
    assert.equal(restoreAuditRows(fixture.store, byKey.B.id).length, 0);

    const otherStore = createV2Store(fixture.dbPath, { orgId: "org_m1_other" });
    t.after(() => {
      try {
        otherStore.close();
      } catch {
        /* already closed */
      }
    });
    const otherEpic = otherStore.createEpic({ title: "Other tenant", objective: "tenant boundary" });
    otherStore.proposePlan(otherEpic.id, {
      objective: "tenant boundary",
      workstreams: [{ key: "Z", title: "Z", role: "implementer", scopeGlobs: ["z/**"] }],
      dependencies: [],
    });
    otherStore.approvePlan(otherEpic.id, { actor: "owner" });
    const otherWs = otherStore.listWorkstreams({ epicId: otherEpic.id })[0];
    otherStore.cancelWorkstream(otherWs.id, { actor: "owner", reason: "tenant cancel" });

    const crossTenant = await fixture.call("POST", `/v1/workstreams/${otherWs.id}/restore`, {
      actor: "owner",
      reason: "must not restore another tenant's stream",
    });
    assert.equal(crossTenant.status, 404);
    assert.equal(otherStore.getWorkstream(otherWs.id).state, "cancelled");
    assert.equal(restoreAuditRows(fixture.store, otherWs.id).length, 0);

    const attempts = await Promise.all([
      fixture.call("POST", `/v1/workstreams/${byKey.A.id}/restore`, {
        actor: "owner",
        reason: "first concurrent restore",
      }),
      fixture.call("POST", `/v1/workstreams/${byKey.A.id}/restore`, {
        actor: "owner",
        reason: "second concurrent restore",
      }),
    ]);
    const statuses = attempts.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    assert.equal(restoreAuditRows(fixture.store, byKey.A.id).length, 1);

    const duplicate = await fixture.call("POST", `/v1/workstreams/${byKey.A.id}/restore`, {
      actor: "owner",
      reason: "duplicate retry",
    });
    assert.equal(duplicate.status, 409);
    assert.equal(restoreAuditRows(fixture.store, byKey.A.id).length, 1);

    const first = await fixture.call("POST", `/v1/workstreams/${byKey.C.id}/restore`, {
      actor: "owner",
      reason: "single restore",
    });
    assert.equal(first.status, 200);
    const again = await fixture.call("POST", `/v1/workstreams/${byKey.C.id}/restore`, {
      actor: "owner",
      reason: "repeat restore",
    });
    assert.equal(again.status, 409);
    assert.equal(restoreAuditRows(fixture.store, byKey.C.id).length, 1);
    const finalRows = (
      await fixture.call("GET", `/v1/workstreams?epicId=${epicId}`)
    ).json.workstreams;
    assert.equal(finalRows.find((w) => w.id === byKey.A.id)?.state, "waiting_human");
    assert.equal(finalRows.find((w) => w.id === byKey.C.id)?.state, "waiting_human");
  }
);

test("WS1: a revoked launch subprocess stops the actual agent and keeps its commit", async (t) => {
  const repo = createGitRepoWithOrigin(t, { repoFullName: "acme/widgets" });
  const dir = tempDir(t, "seos-pause-group-");
  const fakeBin = writeFakeOpencode(tempDir(t, "seos-pause-bin-"));
  const pidFile = join(dir, "agent.pid");
  const root = join(dir, "worktrees");
  const child = fork(new URL("../../../mac-worker/src/run-v2-launch.mjs", import.meta.url), [], {
    detached: true,
    env: {
      ...process.env,
      SEOS_WORKER_REPOS: `${repo.repoFullName}:${repo.repo}`,
      SEOS_WORKTREE_ROOT: root,
      SEOS_V2_MODE: "opencode",
      SEOS_V2_OPENCODE_LIVE: "1",
      SEOS_OPENCODE_BIN: fakeBin,
      SEOS_V2_VERIFY: "0",
      FAKE_AGENT_PID_FILE: pidFile,
      FAKE_AGENT_READY_FILE: join(dir, "ready"),
      FAKE_AGENT_COUNTER_FILE: join(dir, "count"),
    },
  });
  t.after(() => stopLaunchGroup(child.pid));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const branch = "seos/kept-test";
  child.send({ launch: {
    id: "launch-test", correlationId: "pause-test",
    intent: { repo: repo.repoFullName, branch, role: "implementer", prompt: "write work" },
  } });
  await waitFor(() => existsSync(join(dir, "ready")), { timeoutMs: 10000 });
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(isProcessAlive(pid), true);
  const watch = createPauseWatch({ stop: () => stopLaunchGroup(child.pid) });
  watch.begin("launch-test");
  assert.equal(watch.observe({ launchHeld: true }), false);
  assert.equal(watch.observe({ launchHeld: false }), true);
  await exited;
  await waitFor(() => !isProcessAlive(pid), { timeoutMs: 1000 });
  const worktree = join(root, basename(repo.repo), branch.replace(/[^\w.-]+/g, "-"));
  assert.match(runGit(worktree, ["log", "--format=%s"]), /agent work 1/);
});

// F-002: verification shells and proof servers run in their own process groups; pause must end them too.
for (const stage of ["verification", "proof"]) {
  test(`WS1: pausing during ${stage} ends its detached processes and keeps the commit`, async (t) => {
    const repo = createGitRepoWithOrigin(t, { repoFullName: "acme/widgets" });
    const dir = tempDir(t, `seos-pause-${stage}-`);
    const mark = join(dir, "pids");
    // $$ is the detached shell, $! its background child; the marker tells the test both are up.
    const marker = `sleep 300 & echo $$ $! > ${mark}; wait`;
    mkdirSync(join(repo.repo, ".seos"), { recursive: true });
    if (stage === "verification") {
      writeFileSync(join(repo.repo, ".seos/verify.json"), JSON.stringify({ schema_version: 1, commands: [{ name: "hang", run: marker }] }));
    } else {
      writeFileSync(join(repo.repo, ".seos/feature-map.json"), JSON.stringify({
        start: { run: marker, url: "http://127.0.0.1:9", ready_timeout_s: 300 },
        features: [{ path: "/" }],
      }));
    }
    runGit(repo.repo, ["add", "-A"]);
    runGit(repo.repo, ["commit", "-q", "-m", "gate"]);
    runGit(repo.repo, ["push", "-q", "origin", "main"]);
    const root = join(dir, "worktrees");
    const child = fork(new URL("../../../mac-worker/src/run-v2-launch.mjs", import.meta.url), [], {
      detached: true,
      env: {
        ...process.env,
        SEOS_WORKER_REPOS: `${repo.repoFullName}:${repo.repo}`,
        SEOS_WORKTREE_ROOT: root,
        SEOS_V2_MODE: "opencode",
        SEOS_V2_OPENCODE_LIVE: "1",
        SEOS_OPENCODE_BIN: writeFakeOpencode(tempDir(t, "seos-pause-bin-")),
        FAKE_AGENT_HANG_RUNS: "0",
        FAKE_AGENT_COUNTER_FILE: join(dir, "count"),
      },
    });
    let pids = [];
    t.after(() => {
      stopLaunchGroup(child.pid);
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const branch = `seos/kept-${stage}`;
    child.send({ launch: {
      id: `launch-${stage}`, correlationId: `pause-${stage}`,
      intent: { repo: repo.repoFullName, branch, role: "implementer", prompt: "write work", ...(stage === "proof" ? { deliverable: "runtime" } : {}) },
    } });
    const readPids = () => (existsSync(mark) ? readFileSync(mark, "utf8").trim().split(/\s+/).map(Number) : []);
    await waitFor(() => readPids().length === 2, { timeoutMs: 15000 });
    pids = readPids();
    assert.ok(pids.every(isProcessAlive), "verify/proof processes running before pause");
    const watch = createPauseWatch({ stop: () => stopLaunchGroup(child.pid) });
    watch.begin(`launch-${stage}`);
    assert.equal(watch.observe({ launchHeld: false }), true);
    await exited;
    await waitFor(() => !pids.some(isProcessAlive), { timeoutMs: 1000, message: `survivors: ${pids.filter(isProcessAlive)}` });
    const worktree = join(root, basename(repo.repo), branch.replace(/[^\w.-]+/g, "-"));
    assert.match(runGit(worktree, ["log", "--format=%s"]), /agent work 1/);
    assert.equal(runGit(repo.repo, ["ls-remote", "origin", branch]), "", "nothing pushed after pause");
  });
}
