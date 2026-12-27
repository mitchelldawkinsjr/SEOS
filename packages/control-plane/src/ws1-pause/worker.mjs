/**
 * WS1 — worker side of pause.
 *
 * The worker runs one launch at a time. Each launch heartbeat carries its
 * launchId; when the plane answers launchHeld=false (the owner paused the
 * stream), this watcher terminates the agent CLI process tree immediately and
 * records that the launch was paused so the worker keeps its worktree and
 * never pushes or cleans up the branch.
 *
 * Wiring in packages/mac-worker/src/worker.mjs:
 *   1. const watch = createPauseWatch({ ppid: process.pid });
 *   2. after claiming a V2 launch: watch.begin(launch.id);
 *   3. after client.v2Heartbeat(...): watch.observe(reply);
 *   4. before pushing/cleaning up: if (watch.isPaused(launch.id)) use pausedResult(result)
 *      and skip commitAndPushBranch/cleanupWorktree; call watch.end(launch.id) last.
 */
import { spawnSync } from "node:child_process";

/**
 * SIGKILL the launch's process group plus every descendant and its group:
 * verification shells and proof servers are spawned detached (own group), so
 * the launch group alone misses them. Descendants are listed before any kill,
 * while they are still parented to the launch tree.
 */
export function stopLaunchGroup(pid) {
  if (!pid) return;
  const descendants = collectDescendants(pid);
  for (const target of [-pid, ...descendants.flatMap((d) => [-d, d])]) {
    try {
      process.kill(target, "SIGKILL");
    } catch (err) {
      if (err.code !== "ESRCH" && err.code !== "EPERM") throw err;
    }
  }
}

function childPids(ppid) {
  const result = spawnSync("pgrep", ["-P", String(ppid)], { encoding: "utf8" });
  if (result.error || result.status !== 0) return [];
  return String(result.stdout || "")
    .split(/\s+/)
    .map((token) => Number(token))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

function collectDescendants(ppid) {
  const all = [];
  const walk = (parent) => {
    for (const child of childPids(parent)) {
      all.push(child);
      walk(child);
    }
  };
  walk(Number(ppid));
  return all;
}

/**
 * Terminate every descendant process of the worker (the running agent CLI and
 * its tool children). Returns the pids that were signalled.
 */
export function stopAgentProcesses(
  ppid = process.pid,
  { signal = "SIGTERM", killAfterMs = 50 } = {}
) {
  const parent = Number(ppid);
  const probe = spawnSync("pgrep", ["-P", String(parent)], { encoding: "utf8" });
  if (probe.error?.code === "ENOENT") {
    // Minimal hosts without pgrep still have pkill alongside the worker's shutdown path.
    spawnSync("pkill", ["-TERM", "-P", String(parent)]);
    return [];
  }
  const pids = collectDescendants(parent);
  if (!pids.length) return [];
  const signalAll = (pidsToSignal, sig) => {
    for (const pid of pidsToSignal) {
      try {
        process.kill(pid, sig);
      } catch {
        /* already exited */
      }
    }
  };
  signalAll([...pids].reverse(), signal);
  if (killAfterMs > 0) {
    const timer = setTimeout(() => {
      const stillChildren = new Set(collectDescendants(parent));
      for (const pid of pids) {
        if (!stillChildren.has(pid)) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already exited */
        }
      }
    }, Number(killAfterMs));
    timer.unref?.();
  }
  return pids;
}

/**
 * Per-worker pause watcher. `observe` is idempotent per launch and only acts on
 * an explicit launchHeld=false reply (network errors must not kill the run).
 */
export function createPauseWatch({
  ppid = process.pid,
  stop = stopAgentProcesses,
  onPause = null,
} = {}) {
  let active = null;
  const pausedIds = new Set();
  const rememberPaused = (launchId) => {
    pausedIds.add(launchId);
    if (pausedIds.size > 100) {
      pausedIds.delete(pausedIds.values().next().value);
    }
  };

  const watch = {
    begin(launchId) {
      const id = String(launchId);
      active = { launchId: id, paused: false, stopped: false };
      return id;
    },

    end(launchId) {
      if (!launchId) {
        active = null;
        return;
      }
      if (active && active.launchId === String(launchId)) active = null;
    },

    currentLaunchId() {
      return active?.launchId || null;
    },

    /** Feed a launch heartbeat reply. Returns true when it stopped the run. */
    observe(reply) {
      if (!active || !reply || reply.launchHeld !== false) return false;
      if (active.paused) return false;
      active.paused = true;
      rememberPaused(active.launchId);
      if (!active.stopped) {
        active.stopped = true;
        stop(ppid);
      }
      try {
        onPause?.(active.launchId);
      } catch {
        /* an observer must never break the heartbeat loop */
      }
      return true;
    },

    isPaused(launchId) {
      if (launchId == null) return Boolean(active?.paused);
      const id = String(launchId);
      return Boolean(
        (active && active.launchId === id && active.paused) || pausedIds.has(id)
      );
    },

    shouldKeepWorktree(launchId) {
      return watch.isPaused(launchId);
    },

    shouldPush(launchId) {
      return !watch.isPaused(launchId);
    },
  };
  return watch;
}

/** Shape a launch result so the worker skips pushes and keeps the worktree. */
export function pausedResult(
  result,
  { message = "paused by owner; worktree and branch kept" } = {}
) {
  const base = result && typeof result === "object" ? result : {};
  return {
    ...base,
    ok: false,
    code: "paused",
    paused: true,
    keepWorktree: true,
    message: message || base.message || "paused by owner; worktree and branch kept",
  };
}
