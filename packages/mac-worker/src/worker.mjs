#!/usr/bin/env node
/**
 * SEOS attached worker — one heavy job at a time.
 *
 * Talks to the VPS control plane. Legacy issue-jobs still work; V2 remote
 * launches (SEOS_V2_EXECUTION=remote on the plane) are preferred when present.
 *
 * Env:
 *   CONTROL_PLANE_URL
 *   CONTROL_PLANE_TOKEN
 *   SEOS_WORKER_ID (default mac-<hostname>[-<SEOS_WORKER_SLOT>]; must be unique per process)
 *   SEOS_HEARTBEAT_MS (default 30000)
 *   SEOS_POLL_MS (default 15000)
 *   SEOS_WORKER_HARNESS (dry|shell) — legacy jobs only
 *   SEOS_WORKER_LEGACY=1 — also poll legacy v1 jobs while V2 is on (off by default)
 *   SEOS_WORKER_REPOS — V2: owner/repo:/abs/path,...
 *   SEOS_WORKER_REPO_ROOT — V2: parent dir of cloned repos
 *   SEOS_V2_OPENCODE_LIVE (default 1 on worker)
 */
import { createControlPlaneClient } from "./client.mjs";
import { runLocalJob } from "./run-job.mjs";
import { hostname } from "node:os";
import { spawnSync } from "node:child_process";
import {
  runV2Launch,
  workerRepos,
  launchBranch,
  commitAndPushBranch,
  branchHasWork,
  leftoverConflicts,
  cleanupWorktree,
} from "./run-v2-launch.mjs";

const slot = process.env.SEOS_WORKER_SLOT;
const workerId =
  process.env.SEOS_WORKER_ID || `mac-${hostname().split(".")[0]}${slot ? `-${slot}` : ""}`;
const baseUrl = process.env.CONTROL_PLANE_URL;
const token = process.env.CONTROL_PLANE_TOKEN || "";
const heartbeatMs = Number(process.env.SEOS_HEARTBEAT_MS || 30_000);
const pollMs = Number(process.env.SEOS_POLL_MS || 15_000);
const v2Enabled = process.env.SEOS_WORKER_V2 !== "0";
// Legacy v1 jobs (issue → shell harness / Cursor fallback) only when V2 is off or
// explicitly requested: a V2 plane never queues them.
const legacyEnabled = !v2Enabled || process.env.SEOS_WORKER_LEGACY === "1";

const capabilities = (
  process.env.SEOS_WORKER_CAPABILITIES ||
  "local-llm,planning,coding,testing,review,documentation,docker,v2-remote"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

if (!baseUrl) {
  console.error("CONTROL_PLANE_URL is required");
  process.exit(1);
}

const client = createControlPlaneClient({ baseUrl, token });
let busy = false;
let polling = false;
let stopping = false;
let currentLaunchId = null;

async function heartbeat() {
  const payload = {
    id: workerId,
    capabilities,
    busy,
    modelAvailable: process.env.SEOS_MODEL_AVAILABLE !== "0",
    meta: {
      hostname: hostname().split(".")[0],
      // V2 launches run through this runtime; SEOS_WORKER_HARNESS only drives legacy v1 jobs.
      runtime: v2Enabled ? process.env.SEOS_V2_MODE || "opencode" : null,
      harness: process.env.SEOS_WORKER_HARNESS || "dry",
      v2: v2Enabled,
    },
  };
  // Legacy + V2 heartbeats (V2 gate for remote scheduler).
  await client.heartbeat(payload);
  if (!v2Enabled) return null;
  return client.v2Heartbeat({
    id: workerId,
    capabilities,
    busy,
    meta: payload.meta,
    launchId: currentLaunchId,
  });
}

/**
 * Completion must survive a plane restart/deploy: keep retrying transient failures
 * for ~5 min (server dedupes repeats; launch heartbeats keep the claim alive meanwhile).
 */
async function postComplete(launchId, body) {
  for (let i = 0; ; i++) {
    try {
      return await client.v2Complete(launchId, body);
    } catch (err) {
      if ((err.status && err.status < 500) || i >= 30 || stopping) throw err;
      console.warn(`complete retry ${i + 1} for ${launchId}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}

async function pollV2() {
  if (!v2Enabled || busy || stopping) return false;
  const data = await client.v2Claim({
    workerId,
    capabilities,
    repos: workerRepos(),
    meta: { hostname: hostname().split(".")[0] },
  });
  if (!data?.launch) return false;

  busy = true;
  const launch = data.launch;
  currentLaunchId = launch.id;
  const intent = launch.intent || {};
  const wsKey = intent.workstreamKey || launch.workstreamId;
  const branch = launchBranch(launch);
  let result = null;
  console.log("Claimed V2 launch", launch.id, wsKey);
  try {
    // GitHub hub/child claim comments (L&O #2 protocol) — best-effort.
    try {
      const { commentClaim } = await import("./github-protocol.mjs");
      commentClaim({
        hubRef: intent.hubIssueRef || intent.githubIssueRef || null,
        childRef: intent.childIssueRef || intent.workstreamGithubRef || null,
        key: intent.workstreamKey || "WS",
        role: intent.role || "implementer",
        branch,
        host: process.env.SEOS_WORKER_HOST || "mac",
        intent,
      });
    } catch (ghErr) {
      console.warn("GitHub claim comment skipped:", ghErr?.message || ghErr);
    }
    // Optional It handoff (itcan.do) — never blocks claim/complete.
    try {
      const { writeHandoff } = await import("@seos/it-bridge");
      writeHandoff({
        phase: "claimed",
        launchId: launch.id,
        epicId: launch.epicId || intent.epicId || null,
        workstreamId: launch.workstreamId || null,
        workstreamKey: intent.workstreamKey || null,
        workerId,
        state: "claimed",
        summary: `Claimed ${wsKey || launch.id}`,
        intent,
      });
    } catch (handoffErr) {
      console.warn("It handoff skipped:", handoffErr?.message || handoffErr);
    }
    await heartbeat();
    result = await runV2Launch(launch);
    // Fence: if the plane reclaimed this launch while we ran, do not push or publish.
    const hb = await heartbeat().catch(() => null);
    if (hb?.launchHeld === false) {
      console.warn("Lease lost for", launch.id, "— skipping push/PR");
      result = { ...result, ok: false, code: "lease_lost", message: "launch reclaimed during run" };
    }
    // Reviewer: post the verdict on the PR (and mark it ready on approve).
    const rv = result.review;
    if (result.ok && rv && (rv.verdict === "approve" || rv.verdict === "request_changes")) {
      try {
        const { publishReview } = await import("./github-protocol.mjs");
        rv.published = publishReview({
          ...rv,
          key: wsKey,
          cwd: result.cwd,
          intent,
          result,
          model: result.model || null,
        });
        if (!rv.published.ok) console.warn("Review publish incomplete:", rv.published.error);
      } catch (pubErr) {
        console.warn("Review publish skipped:", pubErr?.message || pubErr);
      }
    }
    // Agent left merge conflicts unresolved: fail the run instead of pushing markers.
    if (result.ok && (intent.role || "implementer") !== "reviewer" && result.cwd) {
      const left = leftoverConflicts(result.cwd);
      if (left.length) {
        result = { ...result, ok: false, code: "unresolved_conflicts", message: `merge conflicts left in: ${left.join(", ")}` };
      }
    }
    // Implementer: push branch, open draft PR + bind on control plane.
    if (result.ok && (intent.role || "implementer") !== "reviewer") {
      try {
        if (!commitAndPushBranch(result.cwd, branch, `seos(${wsKey}): agent changes (${launch.id})`)) {
          console.warn("Branch push failed for", branch);
        }
        // Nothing committed relative to base: the agent did not land any work on our
        // branch. Agents sometimes push their own branch and open the PR themselves.
        if (!branchHasWork(result.cwd, intent.baseBranch || "main")) {
          const { findMarkerPullRequest } = await import("./github-protocol.mjs");
          const own = findMarkerPullRequest(intent.repo, launch.workstreamId);
          if (own) {
            result.prRef = own.url;
            result.branch = own.branch || branch;
            if (typeof client.v2BindGithub === "function") {
              await client.v2BindGithub(launch.workstreamId, {
                prRef: own.url,
                branch: own.branch || branch,
                githubIssueRef: intent.childIssueRef || null,
              });
            }
            throw Object.assign(new Error("agent opened its own PR"), { skipPr: true });
          }
          result = {
            ...result,
            ok: false,
            code: "no_changes",
            message: "implementer finished without changing any files; no PR opened",
          };
          throw Object.assign(new Error("no changes"), { skipPr: true });
        }
        const { publishImplementerHandoff } = await import("./github-protocol.mjs");
        const hand = publishImplementerHandoff({
          repoFullName: intent.repo,
          branch,
          base: intent.baseBranch || "main",
          workstreamId: launch.workstreamId,
          key: intent.workstreamKey,
          childRef: intent.childIssueRef || intent.workstreamGithubRef || null,
          hubRef: intent.hubIssueRef || intent.githubIssueRef || null,
          title: `[${intent.workstreamKey || "WS"}] ${intent.title || intent.task || "SEOS workstream"}`,
          cwd: result.cwd,
          intent,
          result,
          model: result.model || null,
        });
        if (hand?.pr?.ok && hand.pr.url) {
          result.prRef = hand.pr.url;
          result.branch = branch;
          if (typeof client.v2BindGithub === "function") {
            await client.v2BindGithub(launch.workstreamId, {
              prRef: hand.pr.url,
              branch,
              githubIssueRef: intent.childIssueRef || null,
            });
          }
        }
      } catch (prErr) {
        if (!prErr?.skipPr) console.warn("Draft PR skipped:", prErr?.message || prErr);
      }
    }
    // Complete is critical — client retries transient fetch failures; still log hard fails.
    await postComplete(launch.id, { workerId, result });
    try {
      const { writeHandoff } = await import("@seos/it-bridge");
      writeHandoff({
        phase: "completed",
        launchId: launch.id,
        epicId: launch.epicId || launch.intent?.epicId || null,
        workstreamId: launch.workstreamId || null,
        workstreamKey: launch.intent?.workstreamKey || null,
        workerId,
        state: result.ok ? "done" : "failed",
        summary: result.ok
          ? `Finished ${launch.intent?.workstreamKey || launch.id}`
          : `Failed ${result.code || "error"}`,
        result,
      });
    } catch {
      /* ignore */
    }
    console.log("Posted V2 result", result.ok ? "ok" : result.code, "for", launch.id);
  } catch (err) {
    console.error("V2 launch failed:", err);
    try {
      await postComplete(launch.id, {
        workerId,
        result: {
          ok: false,
          code: "worker_exception",
          message: err.message || String(err),
        },
      });
    } catch (postErr) {
      console.error("Failed to post V2 error:", postErr);
    }
  } finally {
    if (
      result?.worktree &&
      !cleanupWorktree(result.repoCwd, result.worktree, { force: Boolean(result.disposable) })
    ) {
      console.warn("Kept worktree (dirty or in use):", result.worktree);
    }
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

async function pollLegacy() {
  if (busy) return;
  const data = await client.claim(workerId);
  if (!data?.job) return;

  busy = true;
  const job = data.job;
  console.log("Claimed job", job.id, `issue #${job.issueNumber}`);
  try {
    await heartbeat();
    const result = await runLocalJob(job);
    await client.postResult(job.id, result);
    console.log("Posted result", result.status, "for", job.id);
  } catch (err) {
    console.error("Job failed:", err);
    try {
      await client.postResult(job.id, {
        status: "failed",
        agent: "implementation",
        worker: workerId,
        attempts: 1,
        changedFiles: 0,
        branch: `seos/issue-${job.issueNumber}`,
        failedCommands: [],
        summary: err.message || String(err),
        fallbackRecommended: true,
      });
    } catch (postErr) {
      console.error("Failed to post error result:", postErr);
    }
  } finally {
    busy = false;
    try {
      await heartbeat();
    } catch {
      /* ignore */
    }
  }
}

async function pollOnce() {
  // A slow claim/run must not overlap the next interval tick (double claim).
  if (polling) return;
  polling = true;
  try {
    const tookV2 = await pollV2();
    if (!tookV2 && legacyEnabled) await pollLegacy();
  } finally {
    polling = false;
  }
}

async function loop() {
  console.log(`SEOS mac-worker ${workerId} → ${baseUrl} (v2=${v2Enabled}, legacy=${legacyEnabled})`);
  await heartbeat();

  const hb = setInterval(() => {
    heartbeat().catch((err) => console.error("heartbeat error:", err.message));
  }, heartbeatMs);

  const poll = setInterval(() => {
    pollOnce().catch((err) => console.error("poll error:", err.message));
  }, pollMs);

  // Graceful stop (launchd/Ctrl-C): kill the agent, release the claim so the plane
  // can reschedule now instead of waiting for stale-claim reclaim. Second signal forces exit.
  const shutdown = async (signal) => {
    if (stopping) process.exit(1);
    stopping = true;
    clearInterval(hb);
    clearInterval(poll);
    console.log(`Shutting down mac-worker (${signal})`);
    const launchId = currentLaunchId;
    if (launchId) {
      spawnSync("pkill", ["-TERM", "-P", String(process.pid)]);
      try {
        await Promise.race([
          client.v2Complete(launchId, {
            workerId,
            result: { ok: false, code: "worker_shutdown", message: `worker stopped (${signal})` },
          }),
          new Promise((r) => setTimeout(r, 10_000)),
        ]);
        console.log("Released launch", launchId);
      } catch (err) {
        console.error("Release failed:", err.message);
      }
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // Closing the terminal sends SIGHUP; without this the claim is orphaned until reclaim.
  process.on("SIGHUP", shutdown);

  await pollOnce();
}

loop().catch((err) => {
  console.error(err);
  process.exit(1);
});
