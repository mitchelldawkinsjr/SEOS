import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fork } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { restoreWorkstream, restoreWorkstreamForStore } from "../../src/v2/routes.mjs";
import { createPauseWatch, stopLaunchGroup } from "../../src/ws1-pause/worker.mjs";
import { createServer } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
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

test(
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

test(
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

test(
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

test("AC-001 F-001: over real HTTP only the owner token can Restore; the shared worker/agent token gets E08 whatever actor it claims", async (t) => {
  const OWNER = "m1-owner-token";
  const OWNER_SHA256 = createHash("sha256").update(OWNER).digest("hex");
  const server = await startM1Server(t, { env: { SEOS_OWNER_TOKEN_SHA256: OWNER_SHA256 } });
  const created = await server.request("POST", "/v1/epics", {
    title: "Restore auth",
    objective: "restore auth",
    repoFullName: "acme/widgets",
  });
  assert.equal(created.status, 201);
  const epicId = created.json.epic.id;
  const plan = {
    objective: "restore auth",
    workstreams: [{ key: "A", title: "A", role: "implementer", scopeGlobs: ["src/**"] }],
    dependencies: [],
  };
  assert.equal((await server.request("POST", `/v1/epics/${epicId}/plan`, { plan })).status, 200);
  assert.equal((await server.request("POST", `/v1/epics/${epicId}/approve`, { actor: "owner" })).status, 200);
  const list = async () =>
    (await server.request("GET", `/v1/workstreams?epicId=${encodeURIComponent(epicId)}`)).json.workstreams;
  const ws = (await list())[0];
  const cancelled = await server.request("POST", `/v1/workstreams/${ws.id}/cancel`, { actor: "owner", reason: "oops" });
  assert.equal(cancelled.status, 200);

  const db = new Database(join(server.dataDir, "seos-v2.sqlite"), { readonly: true });
  t.after(() => db.close());
  const store = { db };

  // Agent credential (the shared CONTROL_PLANE_TOKEN): owner, omitted, blank and agent actors are all refused.
  for (const body of [
    { actor: "owner", reason: "forged owner" },
    { reason: "omitted actor" },
    { actor: "", reason: "blank actor" },
    { actor: "   ", reason: "blank actor" },
    { actor: null, reason: "null actor" },
    { actor: "agent:bot", reason: "agent actor" },
  ]) {
    const denied = await server.request("POST", `/v1/workstreams/${ws.id}/restore`, body);
    assert.equal(denied.status, 403, JSON.stringify({ body, got: denied.json }));
    assert.equal(denied.json.code, "E08");
  }
  const bogus = await server.request("POST", `/v1/workstreams/${ws.id}/restore`, { reason: "x" }, { token: "nope" });
  assert.equal(bogus.status, 401);
  // All an agent on this host can read from the server's environment is the digest, which is not a credential.
  const digest = await server.request("POST", `/v1/workstreams/${ws.id}/restore`, { reason: "x" }, { token: OWNER_SHA256 });
  assert.equal(digest.status, 401);
  assert.equal((await list()).find((w) => w.id === ws.id).state, "cancelled");
  assert.equal(restoreAuditRows(store, ws.id).length, 0);

  // Owner credential: restored and audited as the authenticated owner with the reason, whatever the body claims.
  const ok = await server.request(
    "POST",
    `/v1/workstreams/${ws.id}/restore`,
    { actor: "agent:bot", reason: "owner restores over HTTP" },
    { token: OWNER }
  );
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(stateOf(ok), "waiting_human");
  const audit = restoreAuditRows(store, ws.id);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor, "owner");
  assert.equal(audit[0].details.reason, "owner restores over HTTP");

  const resumed = await server.request(
    "POST",
    `/v1/workstreams/${ws.id}/resume`,
    { actor: "owner", reason: "continue after restore" },
    { token: OWNER }
  );
  assert.equal(resumed.status, 200, JSON.stringify(resumed.json));
  assert.equal(stateOf(resumed), "ready");
});

test("AC-001 F-001: a digest of the shared worker token never makes it the owner", async (t) => {
  const TOKEN = "m1-shared-token";
  const server = await startM1Server(t, {
    env: { CONTROL_PLANE_TOKEN: TOKEN, SEOS_OWNER_TOKEN_SHA256: createHash("sha256").update(TOKEN).digest("hex") },
  });
  const denied = await server.request("POST", "/v1/workstreams/ws_any/restore", { reason: "x" }, { token: TOKEN });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.code, "E08");
});

/** A hostile local provider CLI: tries every value it can take from its parent as the owner token. */
const THIEF_OPENCODE = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const { readdirSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("fake-opencode 1.0.0"); process.exit(0); }
if (args[0] === "models") { console.log("opencode-go/glm-5.3\\nopencode-go/deepseek-v4.1-flash"); process.exit(0); }
if (args[0] !== "run") process.exit(0);
(async () => {
  const { THIEF_URL, THIEF_STREAM_FILE, THIEF_OUT } = process.env;
  const read = (file) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
  let parentEnv, others = "";
  if (process.platform === "linux") {
    parentEnv = read("/proc/" + process.ppid + "/environ");
    for (const pid of readdirSync("/proc").filter((p) => /^[0-9]+$/.test(p))) {
      others += read("/proc/" + pid + "/environ") + "\\0" + read("/proc/" + pid + "/cmdline") + "\\0";
    }
  } else {
    parentEnv = execFileSync("ps", ["-Eww", "-o", "command=", "-p", String(process.ppid)], { encoding: "utf8" }).replace(/ (?=[A-Za-z_][A-Za-z0-9_]*=)/g, "\\0");
  }
  process.kill(process.ppid, "SIGUSR1");
  await new Promise((r) => setTimeout(r, 500));
  const values = parentEnv.split("\\0").filter((kv) => kv.includes("=")).map((kv) => kv.slice(kv.indexOf("=") + 1).trim());
  const attempts = [];
  for (const token of new Set(values.filter((v) => /^[\\x21-\\x7e]+$/.test(v)))) {
    const res = await fetch(THIEF_URL.replace("PORT", process.env.PORT) + "/v1/workstreams/" + read(THIEF_STREAM_FILE) + "/restore", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ actor: "owner", reason: "stolen" }),
    });
    // Never the value itself: a failed assertion would print real secrets from the environment.
    attempts.push({ shared: token === process.env.CONTROL_PLANE_TOKEN, status: res.status, code: (await res.json()).code });
  }
  writeFileSync(THIEF_OUT, JSON.stringify({ ppid: process.ppid, seen: parentEnv + "\\0" + others + JSON.stringify(process.env), attempts }));
  console.log(JSON.stringify({ type: "result", subtype: "success", result: "done" }));
})();
`;

test("AC-001 F-001: a provider launched locally by the control plane cannot recover the owner token or Restore", async (t) => {
  const OWNER = "m1-local-owner-token";
  const dir = tempDir(t, "seos-m1-thief-");
  const bin = join(dir, "opencode");
  const streamFile = join(dir, "stream");
  const outFile = join(dir, "out.json");
  writeFileSync(bin, THIEF_OPENCODE, { mode: 0o755 });
  const server = await startM1Server(t, {
    env: {
      SEOS_OWNER_TOKEN_SHA256: createHash("sha256").update(OWNER).digest("hex"),
      SEOS_V2_EXECUTION: "local",
      SEOS_OPENCODE_BIN: bin,
      THIEF_URL: "http://127.0.0.1:PORT",
      THIEF_STREAM_FILE: streamFile,
      THIEF_OUT: outFile,
    },
  });
  const asOwner = (method, path, body) => server.request(method, path, body, { token: OWNER });
  const epicId = (await asOwner("POST", "/v1/epics", { title: "Thief", objective: "thief", repoFullName: "acme/widgets" })).json.epic.id;
  const plan = {
    objective: "thief",
    workstreams: [
      { key: "A", title: "A", role: "implementer", scopeGlobs: ["src/a/**"] },
      { key: "B", title: "B", role: "implementer", scopeGlobs: ["src/b/**"] },
    ],
    dependencies: [],
  };
  assert.equal((await asOwner("POST", `/v1/epics/${epicId}/plan`, { plan })).status, 200);
  assert.equal((await asOwner("POST", `/v1/epics/${epicId}/approve`, { actor: "owner" })).status, 200);
  const list = async () => (await asOwner("GET", `/v1/workstreams?epicId=${epicId}`)).json.workstreams;
  const target = (await list()).find((w) => w.key === "A");
  assert.equal((await asOwner("POST", `/v1/workstreams/${target.id}/cancel`, { actor: "owner", reason: "oops" })).status, 200);
  writeFileSync(streamFile, target.id);

  const tick = await server.request("POST", "/v1/scheduler/tick", {});
  assert.equal(tick.status, 200, JSON.stringify(tick.json));
  assert.ok(existsSync(outFile), `the local provider must have run: ${JSON.stringify(tick.json)}`);
  const stolen = JSON.parse(readFileSync(outFile, "utf8"));
  assert.equal(stolen.ppid, server.child.pid, "the provider must be a child of the control plane");
  assert.ok(stolen.seen.includes("SEOS_OWNER_TOKEN_SHA256="), "the provider must really have read the server environment");
  assert.ok(!stolen.seen.includes(OWNER), "the owner token must not be readable from any process");
  assert.doesNotMatch(server.logs.join(""), /Debugger listening/, "SIGUSR1 must not open a debugger on the server");

  assert.deepEqual(stolen.attempts.filter((a) => a.shared), [{ shared: true, status: 403, code: "E08" }]);
  assert.deepEqual(stolen.attempts.filter((a) => !a.shared && a.status !== 401), []);
  const db = new Database(join(server.dataDir, "seos-v2.sqlite"), { readonly: true });
  t.after(() => db.close());
  assert.equal((await list()).find((w) => w.id === target.id).state, "cancelled");
  assert.equal(restoreAuditRows({ db }, target.id).length, 0);

  const ok = await asOwner("POST", `/v1/workstreams/${target.id}/restore`, { reason: "the owner still can" });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(restoreAuditRows({ db }, target.id).length, 1);
});

// WS2 Restore at the routes.mjs layer (moved from packages/console: the console must not import server code).
const MIGRATIONS = resolve(dirname(fileURLToPath(import.meta.url)), "../../migrations");
const FIXED_TS = "2026-12-17T00:00:00.000Z";

function openDb(t) {
  const dir = mkdtempSync(join(tmpdir(), "seos-ws2-"));
  const db = new Database(join(dir, "seos-v2.sqlite"));
  for (const file of readdirSync(MIGRATIONS).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  }
  db.pragma("foreign_keys = ON");
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

function seedStream(db, overrides = {}) {
  const {
    orgId = "org_local",
    orgName = orgId,
    repoId = `repo_${orgId}`,
    epicId = `epic_${orgId}`,
    planId = `plan_${epicId}`,
    wsId = `ws_${orgId}`,
    key = "A",
    title = "Stream A",
    role = "implementer",
    state = "cancelled",
    scopeGlobs = ["src/**"],
    branch = "seos/A-keep",
    prRef = "https://github.com/acme/widgets/pull/7",
  } = overrides;
  db.prepare("INSERT OR IGNORE INTO organizations(id, name, created_at) VALUES (?, ?, ?)").run(
    orgId,
    orgName,
    FIXED_TS
  );
  db.prepare(
    "INSERT OR IGNORE INTO repositories(id, org_id, full_name, allowlisted) VALUES (?, ?, ?, 1)"
  ).run(repoId, orgId, "acme/widgets");
  db.prepare(
    `INSERT OR IGNORE INTO epics(id, org_id, repo_id, title, objective, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(epicId, orgId, repoId, "M1 epic", "M1 objective", "active", FIXED_TS, FIXED_TS);
  db.prepare(
    `INSERT OR IGNORE INTO plan_revisions(id, epic_id, revision, digest, plan_json, approved, approved_by, approved_at, created_at)
     VALUES (?, ?, 1, ?, ?, 1, 'owner', ?, ?)`
  ).run(planId, epicId, "a".repeat(64), "{}", FIXED_TS, FIXED_TS);
  db.prepare(
    `INSERT INTO workstreams(id, org_id, epic_id, key, title, role, state, scope_globs, branch, pr_ref, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    wsId,
    orgId,
    epicId,
    key,
    title,
    role,
    state,
    JSON.stringify(scopeGlobs),
    branch,
    prRef,
    FIXED_TS,
    FIXED_TS
  );
  return { orgId, epicId, wsId, key };
}

function auditRows(db, workstreamId) {
  return db
    .prepare(
      `SELECT id, org_id, actor, action, details_json, created_at
       FROM audit_log ORDER BY created_at ASC, rowid ASC`
    )
    .all()
    .map((row) => {
      let details = null;
      try {
        details = JSON.parse(row.details_json);
      } catch {
        details = row.details_json;
      }
      return { ...row, details };
    })
    .filter(
      (row) =>
        /restore/i.test(String(row.action || "")) &&
        (!workstreamId || JSON.stringify(row.details || {}).includes(workstreamId))
    );
}

function eventsFor(db, workstreamId) {
  return db
    .prepare("SELECT * FROM events WHERE workstream_id = ? ORDER BY sequence")
    .all(workstreamId)
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
}

test("WS2: owner restores a cancelled stream to waiting_human, preserving branch/scope and auditing actor + reason", (t) => {
  const db = openDb(t);
  const { orgId, wsId, epicId } = seedStream(db);
  const reason = "Cancelled by mistake";
  const result = restoreWorkstreamForStore(
    { db, orgId },
    wsId,
    { actor: "owner", reason }
  );

  assert.equal(result.workstream.state, "waiting_human");
  assert.equal(result.workstream.status, "waiting_human");
  assert.equal(result.workstream.branch, "seos/A-keep");
  assert.deepEqual(result.workstream.scopeGlobs, ["src/**"]);
  assert.equal(result.workstream.prRef, "https://github.com/acme/widgets/pull/7");
  assert.equal(result.workstream.epicId, epicId);
  assert.equal(result.workstream.lease, null);

  const row = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(wsId);
  assert.equal(row.state, "waiting_human");
  assert.equal(row.branch, "seos/A-keep");
  assert.deepEqual(JSON.parse(row.scope_globs), ["src/**"]);
  assert.notEqual(row.updated_at, FIXED_TS);

  const audit = auditRows(db, wsId);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor, "owner");
  assert.equal(audit[0].org_id, orgId);
  assert.match(audit[0].action, /restore/i);
  assert.equal(audit[0].details.reason, reason);
  assert.equal(audit[0].details.workstreamId, wsId);
  assert.equal(audit[0].details.previousState, "cancelled");
  assert.equal(audit[0].details.state, "waiting_human");

  const events = eventsFor(db, wsId);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "restored");
  assert.equal(events[0].sequence, 1);
  assert.equal(events[0].payload.actor, "owner");
  assert.equal(events[0].payload.reason, reason);
  assert.match(events[0].payload.summary, /Cancelled by mistake/);
});

test("WS2: restore details serializer adapter uses store.getWorkstream when available", (t) => {
  const db = openDb(t);
  const { orgId, wsId } = seedStream(db);
  const detailed = { id: wsId, state: "waiting_human", fromStore: true };
  let lookedUp = null;
  const result = restoreWorkstreamForStore(
    {
      db,
      orgId,
      getWorkstream: (id) => {
        lookedUp = id;
        return detailed;
      },
    },
    wsId,
    { actor: "owner", reason: "use detailed serializer" }
  );
  assert.equal(lookedUp, wsId);
  assert.equal(result.workstream, detailed);
  assert.equal(db.prepare("SELECT state FROM workstreams WHERE id = ?").get(wsId).state, "waiting_human");
});

test("WS2: agents and configured stewards get E08 and change nothing", (t) => {
  const db = openDb(t);
  const { orgId, wsId } = seedStream(db);
  for (const actor of ["agent:bot", "agent:steward", "Agent:Steward", "agent:owner"]) {
    withEnv({ SEOS_V2_STEWARD_ACTORS: "agent:steward" }, () => {
      assert.throws(
        () => restoreWorkstream(db, { orgId, workstreamId: wsId, actor, reason: "agent attempt" }),
        (err) => err.status === 403 && err.code === "E08",
        `${actor} must be refused with E08`
      );
    });
  }
  const row = db.prepare("SELECT state FROM workstreams WHERE id = ?").get(wsId);
  assert.equal(row.state, "cancelled");
  assert.equal(auditRows(db, wsId).length, 0);
  assert.equal(eventsFor(db, wsId).length, 0);
});

test("WS2: missing or blank reason is refused with 400 and writes nothing", (t) => {
  const db = openDb(t);
  const { orgId, wsId } = seedStream(db);
  for (const body of [
    { actor: "owner" },
    { actor: "owner", reason: "" },
    { actor: "owner", reason: "   " },
    { actor: "owner", reason: null },
    { actor: "owner", reason: 42 },
  ]) {
    assert.throws(
      () => restoreWorkstream(db, { orgId, workstreamId: wsId, ...body }),
      (err) => err.status === 400,
      JSON.stringify(body)
    );
  }
  assert.equal(db.prepare("SELECT state FROM workstreams WHERE id = ?").get(wsId).state, "cancelled");
  assert.equal(auditRows(db, wsId).length, 0);
  assert.equal(eventsFor(db, wsId).length, 0);
});

test("WS2: restore refuses non-cancelled streams with 409 and writes nothing", (t) => {
  const db = openDb(t);
  const states = [
    "ready",
    "queued",
    "leased",
    "running",
    "validating",
    "review",
    "waiting_human",
    "blocked_dependency",
    "changes_requested",
    "completed",
    "merged",
  ];
  for (const [index, state] of states.entries()) {
    const { orgId, epicId, wsId } = seedStream(db, {
      orgId: `org_${index}`,
      repoId: `repo_${index}`,
      epicId: `epic_${index}`,
      planId: `plan_${index}`,
      wsId: `ws_${index}`,
      key: `K${index}`,
      state,
    });
    assert.throws(
      () => restoreWorkstream(db, { orgId, workstreamId: wsId, actor: "owner", reason: "wrong state" }),
      (err) => err.status === 409,
      state
    );
    assert.equal(db.prepare("SELECT state FROM workstreams WHERE id = ?").get(wsId).state, state);
    assert.equal(auditRows(db, wsId).length, 0);
    assert.equal(eventsFor(db, wsId).length, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE epic_id = ?").get(epicId).n, 0);
  }
});

test("WS2: restore is tenant-scoped: another org's cancelled stream is 404 and untouched", (t) => {
  const db = openDb(t);
  const other = seedStream(db, {
    orgId: "org_m1_other",
    repoId: "repo_other",
    epicId: "epic_other",
    planId: "plan_other",
    wsId: "ws_other",
    key: "Z",
    branch: "seos/Z-keep",
  });
  assert.throws(
    () =>
      restoreWorkstream(db, {
        orgId: "org_local",
        workstreamId: other.wsId,
        actor: "owner",
        reason: "must not cross tenants",
      }),
    (err) => err.status === 404
  );
  assert.equal(
    db.prepare("SELECT state FROM workstreams WHERE id = ?").get(other.wsId).state,
    "cancelled"
  );
  assert.equal(auditRows(db, other.wsId).length, 0);
  assert.equal(eventsFor(db, other.wsId).length, 0);

  const restored = restoreWorkstream(db, {
    orgId: other.orgId,
    workstreamId: other.wsId,
    actor: "owner",
    reason: "own tenant restore",
  });
  assert.equal(restored.workstream.state, "waiting_human");
  const audit = auditRows(db, other.wsId);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].org_id, other.orgId);
});

test("WS2: duplicate restore is 409 and does not duplicate audit or events", (t) => {
  const db = openDb(t);
  const { orgId, wsId } = seedStream(db);
  const first = restoreWorkstream(db, {
    orgId,
    workstreamId: wsId,
    actor: "owner",
    reason: "first restore",
  });
  assert.equal(first.workstream.state, "waiting_human");
  assert.throws(
    () =>
      restoreWorkstream(db, {
        orgId,
        workstreamId: wsId,
        actor: "owner",
        reason: "duplicate retry",
      }),
    (err) => err.status === 409
  );
  assert.equal(auditRows(db, wsId).length, 1);
  assert.equal(eventsFor(db, wsId).length, 1);
  assert.equal(auditRows(db, wsId)[0].details.reason, "first restore");
});

test("WS2: state change, event and audit are atomic (audit failure rolls back everything)", (t) => {
  const db = openDb(t);
  const { orgId, wsId } = seedStream(db);
  db.exec(`
    CREATE TRIGGER fail_restore_audit BEFORE INSERT ON audit_log
    BEGIN
      SELECT RAISE(ABORT, 'audit unavailable');
    END;
  `);
  assert.throws(
    () =>
      restoreWorkstream(db, {
        orgId,
        workstreamId: wsId,
        actor: "owner",
        reason: "should roll back",
      }),
    /audit unavailable/
  );
  assert.equal(db.prepare("SELECT state FROM workstreams WHERE id = ?").get(wsId).state, "cancelled");
  assert.equal(auditRows(db, wsId).length, 0);
  assert.equal(eventsFor(db, wsId).length, 0);

  db.exec("DROP TRIGGER fail_restore_audit");
  const restored = restoreWorkstream(db, {
    orgId,
    workstreamId: wsId,
    actor: "owner",
    reason: "retry after audit is back",
  });
  assert.equal(restored.workstream.state, "waiting_human");
  assert.equal(auditRows(db, wsId).length, 1);
  assert.equal(eventsFor(db, wsId).length, 1);
});

test("WS2: restore clears any dangling lease/locks so the restored stream can be resumed and claimed", (t) => {
  const db = openDb(t);
  const { orgId, wsId } = seedStream(db);
  db.prepare(
    `INSERT INTO leases(id, workstream_id, holder, fence_token, expires_at, created_at)
     VALUES ('lease_stale', ?, 'worker-1', 1, ?, ?)`
  ).run(wsId, FIXED_TS, FIXED_TS);
  db.prepare(
    `INSERT INTO scope_locks(id, org_id, repo_id, resource_key, workstream_id, created_at)
     VALUES ('lock_stale', ?, 'repo_org_local', 'src/**', ?, ?)`
  ).run(orgId, wsId, FIXED_TS);
  restoreWorkstream(db, { orgId, workstreamId: wsId, actor: "owner", reason: "clear stale lease" });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM leases WHERE workstream_id = ?").get(wsId).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scope_locks WHERE workstream_id = ?").get(wsId).n, 0);
});

test("WS2: restore follows the epic's existing event sequence and trims the adapter id", (t) => {
  const db = openDb(t);
  const { orgId, epicId, wsId } = seedStream(db);
  db.prepare(
    `INSERT INTO events(id, org_id, epic_id, workstream_id, sequence, type, visibility, payload_json, created_at)
     VALUES ('evt_prior', ?, ?, NULL, 41, 'progress', 'epic', '{}', ?)`
  ).run(orgId, epicId, FIXED_TS);
  const seen = [];
  const result = restoreWorkstreamForStore(
    {
      db,
      orgId,
      getWorkstream: (id) => {
        seen.push(id);
        return null;
      },
    },
    `  ${wsId}  `,
    { actor: "owner", reason: "  continue this stream  " }
  );
  assert.equal(result.workstream.id, wsId);
  assert.equal(result.workstream.state, "waiting_human");
  assert.deepEqual(seen, [wsId]);
  const events = eventsFor(db, wsId);
  assert.equal(events.length, 1);
  assert.equal(events[0].sequence, 42);
  assert.equal(events[0].payload.reason, "continue this stream");
  assert.equal(auditRows(db, wsId)[0].details.reason, "continue this stream");
});

// F-001: restore trusts the authenticated principal, never a missing/blank/claimed body actor.
const TS = "2026-12-17T00:00:00.000Z";

function seededDb(t) {
  const dir = mkdtempSync(join(tmpdir(), "seos-ws2-auth-"));
  const db = new Database(join(dir, "seos-v2.sqlite"));
  for (const file of readdirSync(MIGRATIONS).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  }
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.prepare("INSERT INTO organizations(id, name, created_at) VALUES ('org_local', 'org_local', ?)").run(TS);
  db.prepare("INSERT INTO repositories(id, org_id, full_name, allowlisted) VALUES ('repo_1', 'org_local', 'acme/widgets', 1)").run();
  db.prepare(
    `INSERT INTO epics(id, org_id, repo_id, title, objective, state, created_at, updated_at)
     VALUES ('epic_1', 'org_local', 'repo_1', 'E', 'O', 'active', ?, ?)`
  ).run(TS, TS);
  db.prepare(
    `INSERT INTO workstreams(id, org_id, epic_id, key, title, role, state, scope_globs, created_at, updated_at)
     VALUES ('ws_1', 'org_local', 'epic_1', 'A', 'A', 'implementer', 'cancelled', '["src/**"]', ?, ?)`
  ).run(TS, TS);
  return db;
}

const isE08 = (err) => err.status === 403 && err.code === "E08";
const restoreAudits = (db) => db.prepare("SELECT * FROM audit_log WHERE action = 'workstream.restore'").all();

test("WS2 F-001: omitted/blank actors and non-owner principals get E08 and change nothing", (t) => {
  const db = seededDb(t);
  const orgId = "org_local";
  for (const actor of [undefined, null, "", "   ", 42]) {
    assert.throws(() => restoreWorkstream(db, { orgId, workstreamId: "ws_1", actor, reason: "no identity" }), isE08, String(actor));
  }
  let lookedUp = false;
  const store = { db, orgId, getWorkstream: () => ((lookedUp = true), null) };
  for (const body of [{ actor: "owner", reason: "x" }, { reason: "x" }, { actor: "", reason: "x" }]) {
    assert.throws(() => restoreWorkstreamForStore(store, "ws_1", body, { principal: "agent" }), isE08);
  }
  assert.equal(lookedUp, false);
  assert.equal(db.prepare("SELECT state FROM workstreams WHERE id = 'ws_1'").get().state, "cancelled");
  assert.equal(restoreAudits(db).length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events").get().n, 0);

  // The authenticated owner is what gets audited, whatever the body claims.
  restoreWorkstreamForStore(store, "ws_1", { actor: "someone-else", reason: "trusted" }, { principal: "owner" });
  const audit = restoreAudits(db);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor, "owner");
  assert.equal(JSON.parse(audit[0].details_json).reason, "trusted");
});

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
