/**
 * M1 acceptance tests — worker login state, heartbeat reporting, and stop-claiming.
 *
 * Written verification-first. Every test drives the public entry points:
 * - packages/mac-worker/src/worker.mjs (spawned CLI process)
 * - the control-plane HTTP routes (POST /v1/workers/v2/heartbeat, POST /v1/workers/v2/claim,
 *   GET /v1/workers/v2, POST /v1/scheduler/tick, GET /v1/remote-launches, ...)
 *
 * They are skipped with test.skip so the suite stays green until WS1/WS2 land; the feature
 * streams remove `.skip` as they implement. Names carry AC-001.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  cliLoggedIn,
  createFakeAgentHome,
  delay,
  enqueueThroughHttp,
  launchesFor,
  makeHeartbeatFixture,
  requireCliLoggedIn,
  secretLeaks,
  startCaptureServer,
  startControlPlane,
  startWorker,
  waitFor,
  workersV2,
} from "../../../test/m1/fixtures.mjs";

test.skip(
  "AC-001 WS1: worker heartbeat reports each agent CLI's login state within one heartbeat and sends no secrets",
  async () => {
    const capture = await startCaptureServer();
    const agent = createFakeAgentHome({
      state: { claude: false, codex: true, opencode: true },
    });
    const workerId = "mac-m1-heartbeat";
    const worker = startWorker({
      name: "mac-m1-heartbeat",
      env: {
        ...agent.env,
        CONTROL_PLANE_URL: capture.url,
        CONTROL_PLANE_TOKEN: "m1-test-token",
        SEOS_WORKER_ID: workerId,
        SEOS_HEARTBEAT_MS: "300",
        SEOS_POLL_MS: "100000",
      },
    });

    try {
      await waitFor(() => capture.heartbeats().length >= 1, {
        timeoutMs: 6_000,
        message: "worker never sent a /v1/workers/v2 heartbeat",
      });
      const first = capture.heartbeats().at(-1);
      assert.ok(first?.json, "heartbeat must be JSON");
      assert.equal(first.json.id, workerId, "heartbeat carries the worker id");

      requireCliLoggedIn(first.json, "claude", false, "signed-out CLI in first heartbeat");
      requireCliLoggedIn(first.json, "codex", true, "signed-in CLI in first heartbeat");
      requireCliLoggedIn(first.json, "opencode", true, "signed-in CLI in first heartbeat");

      const firstSecrets = secretLeaks(capture.requests.map((req) => req.body).join("\n"));
      assert.deepEqual(
        firstSecrets,
        [],
        `heartbeat leaked CLI credentials/account details: ${firstSecrets.join(", ")}`
      );
      assert.deepEqual(
        secretLeaks(worker.output),
        [],
        `worker log leaked CLI credentials/account details: ${secretLeaks(worker.output).join(", ")}`
      );

      // Sign-out/sign-in must be observed by a later heartbeat, not cached at startup.
      const beforeCount = capture.heartbeats().length;
      agent.setState({ claude: true, codex: false, opencode: true });

      await waitFor(() => capture.heartbeats().length > beforeCount, {
        timeoutMs: 3_000,
        message: "no next heartbeat after login change",
      });
      const next = capture.heartbeats()[beforeCount].json;
      requireCliLoggedIn(next, "claude", true);
      requireCliLoggedIn(next, "codex", false);
      requireCliLoggedIn(next, "opencode", true);

      const laterSecrets = secretLeaks(capture.requests.map((req) => req.body).join("\n"));
      assert.deepEqual(
        laterSecrets,
        [],
        `updated heartbeat leaked CLI credentials/account details: ${laterSecrets.join(", ")}`
      );
    } finally {
      await worker.stop();
      await capture.stop();
      agent.cleanup();
    }
  }
);

test.skip(
  "AC-001 WS1: control plane stores CLI login state per worker and /v1/workers/v2 shows online, busy, login state and last seen without secrets",
  async () => {
    const cp = await startControlPlane();
    const agentA = createFakeAgentHome({
      state: { claude: false, codex: true, opencode: true },
    });
    const agentB = createFakeAgentHome({
      state: { claude: true, codex: false, opencode: true },
    });
    const workerA = startWorker({
      name: "worker-a",
      env: {
        ...agentA.env,
        CONTROL_PLANE_URL: cp.baseUrl,
        CONTROL_PLANE_TOKEN: cp.token,
        SEOS_WORKER_ID: "mac-m1-a",
        SEOS_HEARTBEAT_MS: "300",
        SEOS_POLL_MS: "100000",
      },
    });
    const workerB = startWorker({
      name: "worker-b",
      env: {
        ...agentB.env,
        CONTROL_PLANE_URL: cp.baseUrl,
        CONTROL_PLANE_TOKEN: cp.token,
        SEOS_WORKER_ID: "mac-m1-b",
        SEOS_HEARTBEAT_MS: "300",
        SEOS_POLL_MS: "100000",
      },
    });

    try {
      const initial = await waitFor(
        async () => {
          const workers = await workersV2(cp);
          const byId = Object.fromEntries(workers.map((w) => [w.id, w]));
          const a = byId["mac-m1-a"];
          const b = byId["mac-m1-b"];
          if (!a || !b) return null;
          if (cliLoggedIn(a, "claude") !== false || cliLoggedIn(a, "codex") !== true) return null;
          if (cliLoggedIn(b, "claude") !== true || cliLoggedIn(b, "codex") !== false) return null;
          return { workers, a, b };
        },
        {
          timeoutMs: 8_000,
          message: "GET /v1/workers/v2 did not expose login state for both workers",
        }
      );

      requireCliLoggedIn(initial.a, "opencode", true, "worker A opencode state");
      requireCliLoggedIn(initial.b, "opencode", true, "worker B opencode state");

      const responses = [];
      for (const [id, worker] of [
        ["mac-m1-a", initial.a],
        ["mac-m1-b", initial.b],
      ]) {
        assert.equal(worker.id, id);
        assert.equal(typeof worker.busy, "boolean", `${id} busy is a boolean`);
        assert.equal(worker.busy, false, `${id} is idle before claiming`);
        assert.ok(
          worker.healthy === true || worker.online === true,
          `${id} must report online/healthy: ${JSON.stringify(worker)}`
        );
        assert.equal(typeof worker.lastSeenAt, "string", `${id} lastSeenAt is reported`);
        assert.ok(!Number.isNaN(Date.parse(worker.lastSeenAt)), `${id} lastSeenAt is a timestamp`);
        responses.push(worker);
      }
      assert.deepEqual(
        secretLeaks(await cp.request("/v1/workers/v2")),
        [],
        "GET /v1/workers/v2 leaked CLI credentials/account details"
      );

      // Changing one worker's login must replace that worker's state and not touch the other.
      const beforeCount = initial.workers.length;
      agentA.setState({ claude: true, codex: true, opencode: true });
      const updated = await waitFor(
        async () => {
          const workers = await workersV2(cp);
          const byId = Object.fromEntries(workers.map((w) => [w.id, w]));
          const a = byId["mac-m1-a"];
          const b = byId["mac-m1-b"];
          if (!a || !b) return null;
          if (cliLoggedIn(a, "claude") !== true || cliLoggedIn(a, "codex") !== true) return null;
          if (cliLoggedIn(b, "claude") !== true || cliLoggedIn(b, "codex") !== false) return null;
          return workers;
        },
        {
          timeoutMs: 3_000,
          message:
            "worker A's updated login state was not stored while worker B kept its own state",
        }
      );

      assert.equal(updated.filter((w) => w.id === "mac-m1-a").length, 1, "one row per worker id");
      assert.equal(updated.filter((w) => w.id === "mac-m1-b").length, 1, "one row per worker id");
      assert.equal(updated.length, beforeCount, "duplicate heartbeats must not create extra workers");
      requireCliLoggedIn(updated.find((w) => w.id === "mac-m1-b"), "codex", false, "worker B still logged out");
    } finally {
      await workerA.stop();
      await workerB.stop();
      await cp.stop();
      agentA.cleanup();
      agentB.cleanup();
    }
  }
);

test.skip(
  "AC-001 WS2: a worker whose required CLI is logged out does not claim launches needing it and resumes after sign-in",
  async () => {
    const cp = await startControlPlane();
    const repoDir = mkdtempSync(join(tmpdir(), "seos-m1-repo-"));
    const agent = createFakeAgentHome({
      state: { claude: false, codex: true, opencode: true },
    });
    const workerId = "mac-m1-claude-out";
    const worker = startWorker({
      name: workerId,
      env: {
        ...agent.env,
        CONTROL_PLANE_URL: cp.baseUrl,
        CONTROL_PLANE_TOKEN: cp.token,
        SEOS_WORKER_ID: workerId,
        SEOS_HEARTBEAT_MS: "250",
        SEOS_POLL_MS: "80",
        SEOS_WORKER_REPOS: `acme/widgets:${repoDir}`,
      },
    });

    try {
      await waitFor(
        async () => {
          const workerRow = (await workersV2(cp)).find((w) => w.id === workerId);
          return workerRow && cliLoggedIn(workerRow, "claude") === false;
        },
        { timeoutMs: 8_000, message: "worker never reported its Claude CLI as logged out" }
      );

      const { workstreams } = await enqueueThroughHttp(cp, {
        title: "m1 claude logged out",
        workstreams: [
          {
            key: "C",
            title: "Claude work",
            role: "reviewer",
            tier: "complex",
            scopeGlobs: ["src/claude/**"],
          },
        ],
      });
      assert.equal(workstreams.length, 1);
      const ws = workstreams[0];
      const launch = await waitFor(
        async () => (await launchesFor(cp, ws.id))[0] || null,
        { timeoutMs: 3_000, message: "scheduler did not enqueue the Claude launch" }
      );
      assert.equal(launch.intent?.provider, "Claude Pro", "fixture launch requires the Claude CLI");

      // Give several heartbeat + claim cycles a chance to (wrongly) claim/fail it.
      await delay(900);
      const stillQueued = await launchesFor(cp, ws.id);
      assert.equal(stillQueued.length, 1);
      assert.equal(
        stillQueued[0].state,
        "queued",
        `logged-out worker must not claim a launch needing Claude: ${JSON.stringify(stillQueued[0])}`
      );
      assert.equal(stillQueued[0].claimedBy ?? null, null, "no claim holder");
      assert.equal(stillQueued[0].result ?? null, null, "no failed login result recorded");
      assert.doesNotMatch(worker.output, /Claimed V2 launch/, "worker must not log a claim while logged out");

      assert.match(worker.output, /claude/i, "worker log says which CLI is logged out");
      assert.match(
        worker.output,
        /(logged[\s_-]?out|not[\s_-]?logged[\s_-]?in|isn'?t[\s_-]?logged[\s_-]?in|signed[\s_-]?out|needs?[\s_-]?(?:a[\s_-]?)?login|login[\s_-]?(?:needed|required)|no[\s_-]?login|skipp?ing)/i,
        "worker log says it is not claiming while the CLI is logged out"
      );

      // Sign in: the next heartbeat updates the plane and claiming resumes.
      agent.setState({ claude: true });
      await waitFor(
        async () => {
          const workerRow = (await workersV2(cp)).find((w) => w.id === workerId);
          return workerRow && cliLoggedIn(workerRow, "claude") === true;
        },
        { timeoutMs: 3_000, message: "worker did not report Claude signed in within one heartbeat" }
      );

      const claimed = await waitFor(
        async () => {
          const rows = await launchesFor(cp, ws.id);
          const row = rows[0];
          return row && row.claimedBy === workerId ? row : null;
        },
        {
          timeoutMs: 5_000,
          message: `worker did not resume claiming after sign-in. Output:\n${worker.output}`,
        }
      );
      assert.notEqual(claimed.result?.code, "auth_required", "not failed for an auth reason");
      assert.notEqual(claimed.result?.code, "claude_login", "not failed for a login reason");
    } finally {
      await worker.stop();
      await cp.stop();
      agent.cleanup();
      rmSync(repoDir, { recursive: true, force: true });
    }
  }
);

test.skip(
  "AC-001 WS2: a logged-out CLI stalls only launches that require it; launches on signed-in CLIs still claim",
  async () => {
    const cp = await startControlPlane();
    const repoDir = mkdtempSync(join(tmpdir(), "seos-m1-repo-"));
    const agent = createFakeAgentHome({
      state: { claude: false, codex: true, opencode: true },
    });
    const workerId = "mac-m1-only-claude-out";
    const worker = startWorker({
      name: workerId,
      env: {
        ...agent.env,
        CONTROL_PLANE_URL: cp.baseUrl,
        CONTROL_PLANE_TOKEN: cp.token,
        SEOS_WORKER_ID: workerId,
        SEOS_HEARTBEAT_MS: "250",
        SEOS_POLL_MS: "80",
        SEOS_WORKER_REPOS: `acme/widgets:${repoDir}`,
      },
    });

    try {
      await waitFor(
        async () => {
          const workerRow = (await workersV2(cp)).find((w) => w.id === workerId);
          return workerRow && cliLoggedIn(workerRow, "claude") === false;
        },
        { timeoutMs: 8_000, message: "worker never reported its Claude CLI as logged out" }
      );

      const { workstreams } = await enqueueThroughHttp(cp, {
        title: "m1 selective claiming",
        workstreams: [
          {
            key: "C",
            title: "Claude work",
            role: "reviewer",
            tier: "complex",
            scopeGlobs: ["src/claude/**"],
          },
          {
            key: "X",
            title: "Codex work",
            role: "reviewer",
            tier: "routine",
            scopeGlobs: ["src/codex/**"],
          },
          {
            key: "O",
            title: "OpenCode work",
            role: "researcher",
            scopeGlobs: ["src/open/**"],
          },
        ],
      });
      assert.equal(workstreams.length, 3);
      const byKey = Object.fromEntries(workstreams.map((w) => [w.key, w]));
      const launches = await waitFor(
        async () => {
          const out = {};
          for (const key of ["C", "X", "O"]) {
            const rows = await launchesFor(cp, byKey[key].id);
            if (!rows[0]) return null;
            out[key] = rows[0];
          }
          return out;
        },
        { timeoutMs: 3_000, message: "scheduler did not enqueue all three provider launches" }
      );
      assert.equal(launches.C.intent?.provider, "Claude Pro");
      assert.equal(launches.X.intent?.provider, "ChatGPT Plus");
      assert.equal(launches.O.intent?.provider, "OpenCode Go");

      const claimed = await waitFor(
        async () => {
          const codex = (await launchesFor(cp, byKey.X.id))[0];
          const opencode = (await launchesFor(cp, byKey.O.id))[0];
          if (codex.claimedBy !== workerId || opencode.claimedBy !== workerId) return null;
          return { codex, opencode };
        },
        {
          timeoutMs: 5_000,
          message: `worker did not keep claiming launches for its signed-in CLIs. Output:\n${worker.output}`,
        }
      );
      assert.notEqual(claimed.codex.result?.code, "auth_required");
      assert.notEqual(claimed.opencode.result?.code, "auth_required");

      const claudeFinal = (await launchesFor(cp, byKey.C.id))[0];
      assert.equal(
        claudeFinal.state,
        "queued",
        `Claude launch must remain queued while Claude is logged out: ${JSON.stringify(claudeFinal)}`
      );
      assert.equal(claudeFinal.claimedBy ?? null, null);
      assert.equal(claudeFinal.result ?? null, null);
      assert.equal(
        worker.output.includes(`Claimed V2 launch ${launches.C.id}`),
        false,
        "worker must never claim the Claude launch while Claude is logged out"
      );
    } finally {
      await worker.stop();
      await cp.stop();
      agent.cleanup();
      rmSync(repoDir, { recursive: true, force: true });
    }
  }
);

test.skip("AC-001 WS1: unauthenticated heartbeat cannot replace a worker's login state", async (t) => {
  const cp = await startControlPlane();
  t.after(() => cp.stop());
  const worker = makeHeartbeatFixture({ id: "mac-m1-auth", clis: { claude: false } });
  const heartbeat = (body, authToken = cp.token) => cp.request("/v1/workers/v2/heartbeat", {
    method: "POST", body, authToken,
  });
  assert.equal((await heartbeat(worker)).status, 200);
  const before = (await workersV2(cp)).find((row) => row.id === worker.id);
  requireCliLoggedIn(before, "claude", false);
  const replacement = makeHeartbeatFixture({ id: worker.id, clis: { claude: true }, busy: true });
  for (const token of ["", "wrong-token"]) {
    assert.equal((await heartbeat(replacement, token)).status, 401);
    assert.equal((await cp.request("/v1/workers/v2", { authToken: token })).status, 401);
  }
  const after = (await workersV2(cp)).find((row) => row.id === worker.id);
  assert.deepEqual(after, before, "refused requests cannot mutate the stored heartbeat");
  assert.equal((await heartbeat(replacement)).status, 200);
  requireCliLoggedIn((await workersV2(cp)).find((row) => row.id === worker.id), "claude", true);
});
