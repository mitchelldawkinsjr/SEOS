import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import {
  createGitRepoWithOrigin,
  isProcessAlive,
  runGit,
  sleep,
  tempDir,
  waitFor,
  withEnv,
  writeFakeGh,
  writeFakeOpencode,
} from "../v2/fixtures/m1.mjs";
import {
  TEST_TOKEN,
  startPauseServer,
  startPauseWorker,
  waitFor as harnessWaitFor,
} from "./fixtures/harness.mjs";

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
    const server = await startPauseServer(t);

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
    t.after(() => {
      proxy.closeAllConnections();
      proxy.close();
    });

    const worker = await startPauseWorker(t, {
      url: `http://127.0.0.1:${proxy.address().port}`,
      token: TEST_TOKEN,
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
    // The harness uses TEST_TOKEN by default; this server was created with M1_TOKEN.
    assert.equal(worker.workerId, "mac-ws1-test");

    await harnessWaitFor(
      async () => {
        const res = await server.request("GET", "/v1/workers/v2");
        return (res.json.workers || []).some((w) => w.id === worker.workerId);
      },
      { timeoutMs: 10_000, message: "worker did not register" }
    );

    const tick = await withEnv(
      {
        SEOS_V2_EXECUTION: "remote",
        SEOS_V2_MODE: "opencode",
        SEOS_V2_OPENCODE_LIVE: "1",
        SEOS_V2_VERIFY: "0",
      },
      async () => server.request("POST", "/v1/scheduler/tick", { holder: "m1-pause" })
    );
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

    const pauseStarted = performance.now();
    const paused = await server.request(
      "POST",
      `/v1/workstreams/${ws.id}/pause`,
      { actor: "owner", reason: "hold while I review" }
    );
    assert.equal(paused.status, 200);
    assert.equal(paused.json.workstream?.state, "waiting_human");

    const pauseAcknowledged = performance.now();
    const deadline = pauseStarted + heartbeatMs + schedulingToleranceMs;
    const firstHeartbeat = () =>
      heartbeats.find(
        (hb) => hb.receivedAt >= pauseAcknowledged || (hb.at >= pauseStarted && hb.held === false)
      );
    await waitFor(() => !isProcessAlive(agentPid), {
      timeoutMs: Math.max(0, deadline - performance.now()),
      intervalMs: 10,
      message: "the agent process was not stopped within one heartbeat",
    });
    const stoppedAt = performance.now();
    assert.equal(
      firstHeartbeat()?.held,
      false,
      "first post-pause launch heartbeat must revoke the launch"
    );
    assert.ok(stoppedAt <= deadline, "agent must exit within one heartbeat of pause");
    assert.ok(
      stoppedAt <= firstHeartbeat().at + schedulingToleranceMs,
      "agent must exit after the first lost-launch heartbeat, before the next heartbeat"
    );

    const timeline = await server.request("GET", `/v1/epics/${epicId}/timeline`);
    const pausedEv = timeline.json.events.find(
      (event) =>
        (!event.workstreamId || event.workstreamId === ws.id) &&
        (event.type === "paused" || event.payload?.code === "paused")
    );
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
    assert.equal(resumed.json.workstream?.state, "ready");

    const resumeTick = await withEnv(
      {
        SEOS_V2_EXECUTION: "remote",
        SEOS_V2_MODE: "opencode",
        SEOS_V2_OPENCODE_LIVE: "1",
        SEOS_V2_VERIFY: "0",
      },
      async () => server.request("POST", "/v1/scheduler/tick", { holder: "m1-resume" })
    );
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
