/**
 * Test-only V2 worker that exercises the real mac-worker launch runner with the
 * WS1 pause watcher wired in exactly where worker.mjs is expected to call it.
 * The production wiring stream applies the same hook to worker.mjs.
 */
import { createControlPlaneClient } from "../../../../mac-worker/src/client.mjs";
import {
  runV2Launch,
  workerRepos,
  launchBranch,
  commitAndPushBranch,
  cleanupWorktree,
} from "../../../../mac-worker/src/run-v2-launch.mjs";
import { createLogBatcher } from "../../../../mac-worker/src/stream-runner.mjs";
import { createPauseWatch, pausedResult } from "../../../src/ws1-pause/worker.mjs";

const baseUrl = process.env.CONTROL_PLANE_URL;
const token = process.env.CONTROL_PLANE_TOKEN || "";
const workerId = process.env.SEOS_WORKER_ID || "pause-worker";
const heartbeatMs = Number(process.env.SEOS_HEARTBEAT_MS || 300);
// Mirror the production worker: probe twice per configured heartbeat while a
// launch is held so a pause is seen inside one heartbeat under load.
const heartbeatIntervalMs = Math.max(50, Math.floor(heartbeatMs / 2));
const pollMs = Number(process.env.SEOS_POLL_MS || 80);
const capabilities = ["v2-remote"];
const client = createControlPlaneClient({ baseUrl, token });
const watch = createPauseWatch({ ppid: process.pid });

let busy = false;
let polling = false;
let stopping = false;
let currentLaunchId = null;

async function heartbeat() {
  const meta = { v2: true, hostname: "pause-test" };
  const reply = await client.v2Heartbeat({
    id: workerId,
    capabilities,
    busy,
    meta,
    launchId: currentLaunchId,
  });
  // A launchHeld=false reply kills the running agent immediately and marks
  // this launch paused so its worktree is kept and nothing is pushed.
  watch.observe(reply);
  return reply;
}

async function pollV2() {
  if (busy || stopping) return false;
  const data = await client.v2Claim({
    workerId,
    capabilities,
    repos: workerRepos(),
    meta: { v2: true, hostname: "pause-test" },
  });
  if (!data?.launch) return false;
  busy = true;
  const launch = data.launch;
  currentLaunchId = launch.id;
  watch.begin(launch.id);
  const intent = launch.intent || {};
  const branch = launchBranch(launch);
  let result = null;
  console.log("Claimed V2 launch", launch.id);
  try {
    await heartbeat();
    if (watch.isPaused(launch.id)) {
      result = pausedResult({});
    } else {
      const logBatch = createLogBatcher((events) =>
        client.v2LaunchEvents(launch.id, { workerId, events }).catch(() => {})
      );
      try {
        result = await runV2Launch(launch, process.env, {
          onLog: (ev) => logBatch.push(ev),
          workerId,
        });
      } finally {
        await logBatch.flush().catch(() => {});
      }
    }
    const hb = await heartbeat().catch(() => null);
    const paused = watch.isPaused(launch.id);
    if (paused) {
      result = pausedResult(result);
      console.log("Paused", launch.id, "kept worktree", result.worktree || "");
    } else if (hb?.launchHeld !== true) {
      console.warn("Lease lost for", launch.id, "- skipping push");
      result = { ...result, ok: false, code: "lease_lost", message: "launch reclaimed during run" };
    }
    if (!paused && hb?.launchHeld === true && result.ok && (intent.role || "implementer") !== "reviewer") {
      if (!commitAndPushBranch(result.cwd, branch, `seos(${intent.workstreamKey || "ws"}): agent changes (${launch.id})`)) {
        result = {
          ...result,
          ok: false,
          code: "push_failed",
          message: `could not push ${branch} to origin`,
        };
      } else {
        result = { ...result, branch };
      }
    }
    await client.v2Complete(launch.id, { workerId, result });
  } catch (err) {
    console.error("V2 launch failed:", err?.message || err);
  } finally {
    if (
      !watch.isPaused(launch.id) &&
      result?.worktree &&
      !cleanupWorktree(result.repoCwd, result.worktree, { force: Boolean(result.disposable) })
    ) {
      console.warn("Kept worktree", result.worktree);
    }
    watch.end(launch.id);
    busy = false;
    currentLaunchId = null;
    try {
      await heartbeat();
    } catch {
      /* ignore */
    }
  }
  return true;
}

async function loop() {
  console.log(`pause-test worker ${workerId} -> ${baseUrl}`);
  await heartbeat();
  setInterval(() => {
    heartbeat().catch((err) => console.error("heartbeat error:", err.message));
  }, heartbeatIntervalMs);
  setInterval(() => {
    if (polling) return;
    polling = true;
    pollV2()
      .catch((err) => console.error("poll error:", err.message))
      .finally(() => {
        polling = false;
      });
  }, pollMs);
  const stop = () => {
    if (stopping) process.exit(1);
    stopping = true;
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

loop().catch((err) => {
  console.error(err);
  process.exit(1);
});
