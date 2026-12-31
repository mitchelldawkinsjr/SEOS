/**
 * What the Command Center shows about workers: attached machines as their heartbeats say, and
 * cloud agents by the work they hold.
 *
 * A cloud agent reports between tool calls, so the 90-second heartbeat window that tells an
 * attached worker is alive would call it offline while it works. While it holds a launch (or the
 * SEOS improvement task) it counts as working until the cloud silence window ends. Without work it
 * is "waiting" for as long as it keeps claiming, then its session has "ended" and it leaves the
 * worker list: a new session gets a new id, so nothing comes back under the old one.
 */
import { agentOf } from "./cloud-worker.mjs";
import { currentImprovement } from "./cloud-improvement.mjs";
import { claimMaxSeconds, cloudTimings, isCloudWorkerId } from "./store.mjs";

function heldWork(store, launch) {
  const intent = launch.intent || {};
  const ws = store.getWorkstream(launch.workstreamId);
  return {
    kind: "workstream",
    key: ws?.key || intent.workstreamKey || null,
    title: ws?.title || intent.title || null,
    fixRound: Boolean(intent.repair),
    role: intent.role || null,
    repo: intent.repo || null,
    epicId: launch.epicId || null,
    workstreamId: launch.workstreamId || null,
    since: launch.claimedAt || null,
  };
}

function improvementWork(task) {
  return {
    kind: "improvement",
    key: null,
    title: "SEOS improvement task",
    fixRound: false,
    role: "implementer",
    repo: task.repo || null,
    epicId: null,
    workstreamId: null,
    since: task.claimedAt || null,
  };
}

function describeWorkers(store, nowMs) {
  const timings = cloudTimings();
  const claimed = new Map(store.listRemoteLaunches({ state: "claimed", limit: 100 }).map((l) => [l.claimedBy, l]));
  const improvement = currentImprovement(store, { nowMs, timings });
  return store.listWorkerHeartbeats().map((w) => {
    const launch = claimed.get(w.id);
    const cloud = isCloudWorkerId(w.id);
    let work = launch ? heldWork(store, launch) : null;
    if (!cloud) return { ...w, cloud: false, work };
    if (!work && improvement?.workerId === w.id) work = improvementWork(improvement);
    const inTouch = nowMs - Date.parse(w.lastSeenAt) < timings.silenceSeconds * 1000;
    return {
      ...w,
      cloud: true,
      agent: agentOf(w.id),
      status: work ? (inTouch ? "working" : "quiet") : w.healthy ? "waiting" : "ended",
      healthy: work ? inTouch : w.healthy,
      busy: Boolean(work),
      work,
    };
  });
}

/** Cloud totals, so a screen can say that none is working and when one was last here. */
function cloudSummary(workers) {
  const cloud = workers.filter((w) => w.cloud);
  const last = cloud.reduce((a, b) => (!a || b.lastSeenAt > a.lastSeenAt ? b : a), null);
  return {
    working: cloud.filter((w) => w.work).length,
    waiting: cloud.filter((w) => w.status === "waiting").length,
    last: last ? { agent: last.agent, lastSeenAt: last.lastSeenAt } : null,
  };
}

/** Workers for the strip and the Runtime page. */
export function workerBoard(store, { nowMs = Date.now() } = {}) {
  const all = describeWorkers(store, nowMs);
  return { workers: all.filter((w) => w.status !== "ended"), cloud: cloudSummary(all) };
}

/** The agent roster with cloud agents under the same rules; ended sessions stay for its time window. */
export function rosterBoard(store, { nowMs = Date.now() } = {}) {
  const all = describeWorkers(store, nowMs);
  const byId = new Map(all.filter((w) => w.cloud).map((w) => [w.id, w]));
  const agents = store.agentRoster().map((a) => {
    const w = byId.get(a.id);
    if (!w) return a;
    const improving = w.work?.kind === "improvement";
    return {
      ...a,
      cloud: true,
      agent: w.agent,
      status: improving ? "running" : w.work ? a.status : w.status,
      ...(improving ? { currentAssignment: w.work.title, role: w.work.role, since: w.work.since } : {}),
    };
  });
  return { agents, cloud: cloudSummary(all) };
}

/** Longest a claim may run before the doctor calls it stale: cloud agents get their own limit. */
export function claimLimitMs(workerId) {
  return (isCloudWorkerId(workerId) ? cloudTimings().hardMaxSeconds : claimMaxSeconds()) * 1000;
}
