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
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function detachedRegistryDir() {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return join(tmpdir(), `seos-launch-detached-${uid}`);
}

function detachedRegistryPath(launchPid) {
  return join(detachedRegistryDir(), `${Number(launchPid)}.pids`);
}

function readDetachedPids(launchPid) {
  try {
    return String(readFileSync(detachedRegistryPath(launchPid), "utf8"))
      .split(/\s+/)
      .map((token) => Number(token))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

/**
 * Track a detached verification shell / proof server under the launch (parent)
 * pid that spawned it. stopLaunchGroup cannot discover these through the
 * launch group, and spawning pgrep on the pause path is too slow to fit inside
 * one heartbeat under load.
 */
export function registerDetachedProcess(pid, launchPid = process.pid) {
  const child = Number(pid);
  const owner = Number(launchPid);
  if (!Number.isInteger(child) || child <= 0 || !Number.isInteger(owner) || owner <= 0) return;
  try {
    mkdirSync(detachedRegistryDir(), { recursive: true, mode: 0o700 });
    appendFileSync(detachedRegistryPath(owner), `${child}\n`);
  } catch {
    /* tracking is best-effort; the launch group is still killed */
  }
}

export function unregisterDetachedProcess(pid, launchPid = process.pid) {
  const child = Number(pid);
  const owner = Number(launchPid);
  if (!Number.isInteger(child) || child <= 0 || !Number.isInteger(owner) || owner <= 0) return;
  const file = detachedRegistryPath(owner);
  const remaining = readDetachedPids(owner).filter((entry) => entry !== child);
  try {
    if (remaining.length) writeFileSync(file, `${remaining.join("\n")}\n`);
    else rmSync(file, { force: true });
  } catch {
    /* best-effort */
  }
}

function killTarget(target) {
  try {
    process.kill(target, "SIGKILL");
  } catch (err) {
    if (err.code !== "ESRCH" && err.code !== "EPERM") throw err;
  }
}

/**
 * SIGKILL the launch's process group immediately, plus any detached children
 * (verification shells and proof servers) registered under the launch pid.
 * The launch group kill is a single syscall so pause stops the agent well
 * inside one heartbeat; no process-table spawn is on this critical path.
 */
export function stopLaunchGroup(pid) {
  if (!pid) return;
  const owner = Number(pid);
  if (!Number.isInteger(owner) || owner <= 0) return;
  const detached = readDetachedPids(owner);
  try {
    rmSync(detachedRegistryPath(owner), { force: true });
  } catch {
    /* already gone */
  }
  killTarget(-owner);
  killTarget(owner);
  for (const child of detached) {
    killTarget(-child);
    killTarget(child);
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

/** One process-table snapshot; pgrep per level is slow when the machine is busy. */
function processTable() {
  const result = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  if (result.error || result.status !== 0) return null;
  const rows = [];
  for (const line of String(result.stdout || "").split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]) });
  }
  // `ps` itself is a transient child of this process; never treat it as a target.
  return result.pid ? rows.filter((row) => row.pid !== result.pid) : rows;
}

function descendantsFromTable(rows, ppid) {
  const children = new Map();
  for (const { pid, ppid: parent } of rows) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(pid);
  }
  const all = [];
  const walk = (parent) => {
    for (const child of children.get(parent) || []) {
      all.push(child);
      walk(child);
    }
  };
  walk(Number(ppid));
  return all;
}

function collectDescendants(ppid, table = processTable()) {
  if (table) return descendantsFromTable(table, ppid);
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
  const table = processTable();
  if (!table) {
    const probe = spawnSync("pgrep", ["-P", String(parent)], { encoding: "utf8" });
    if (probe.error?.code === "ENOENT") {
      // Minimal hosts without pgrep still have pkill alongside the worker's shutdown path.
      spawnSync("pkill", ["-TERM", "-P", String(parent)]);
      return [];
    }
  }
  const pids = collectDescendants(parent, table);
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
