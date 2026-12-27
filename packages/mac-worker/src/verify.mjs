/**
 * P2 deterministic pre-review gate (No LLM). Runs the repository's verification profile
 * against the implementer's worktree before any reviewer is dispatched.
 *
 * Profile: `.seos/verify.json` on the BASE branch (never the agent's copy, so an agent cannot
 * weaken its own gate):
 *   { "schema_version": 1, "commands": [
 *       { "name": "deps", "run": "npm ci --prefer-offline", "setup": true },
 *       { "name": "test", "run": "npm test", "timeout_s": 600 } ] }
 * Worktrees start without installed dependencies; a `setup` step failing is an environment
 * problem, never a defect in the change.
 * No profile → status "not_configured": existing behavior, recorded so it shows as unknown.
 */
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readBaseJson, runPolicy, runtimeChange } from "./policy.mjs";
import { describeArtifact, dropUntracked, filesMatching, runFeatureProof } from "./proof.mjs";
import { registerDetachedProcess, unregisterDetachedProcess } from "../../control-plane/src/ws1-pause/worker.mjs";

const ENV_ALLOW = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "USER", "SHELL", "NVM_DIR", "VOLTA_HOME"];
const TAIL = 4000;

/** Read the profile from the base branch. Returns null when the repo has none. */
export function loadVerifyProfile(worktree, base = "main") {
  for (const ref of [`origin/${base}`, base]) {
    try {
      const raw = execFileSync("git", ["show", `${ref}:.seos/verify.json`], {
        cwd: worktree,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const p = JSON.parse(raw);
      const commands = (Array.isArray(p?.commands) ? p.commands : [])
        .filter((c) => c && typeof c.run === "string" && c.run.trim())
        .map((c) => ({
          name: String(c.name || c.run).slice(0, 80),
          run: c.run,
          timeoutMs: Math.min(Math.max(Number(c.timeout_s) || 600, 1), 3600) * 1000,
          setup: c.setup === true,
          artifacts: Array.isArray(c.artifacts) ? c.artifacts.map(String) : [],
        }));
      return { commands, invalid: p?.schema_version !== 1 || !commands.length };
    } catch {
      /* try next ref */
    }
  }
  return null;
}

/**
 * Environment problem (tool missing, not executable, timed out, could not start) vs. a defect
 * in the change. Environment failures must not trigger another agent run or model escalation.
 */
export function classifyExit({ status, signal, error, timedOut }) {
  if (timedOut || error || signal || status === 126 || status === 127) return "environment";
  return status === 0 ? "passed" : "defect";
}

/** Minimal env: no tokens, keys or credentials reach repository commands. */
export function gateEnv(env = process.env) {
  const out = { CI: "1", SEOS_VERIFY: "1" };
  for (const k of ENV_ALLOW) if (env[k] != null) out[k] = env[k];
  return out;
}

/**
 * @returns {{ status: "passed"|"failed"|"env_failed"|"not_configured", headSha: string|null,
 *   results: Array<{ name, command, exitCode, durationMs, class, tail }> }}
 */
/**
 * Async on purpose: a synchronous spawn would block the event loop for the whole run, stopping
 * the worker's heartbeat timer so the plane could reclaim the launch mid-gate.
 */
function runCommand(command, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    let out = "";
    let timedOut = false;
    const keep = (d) => {
      out = (out + d).slice(-64 * 1024);
    };
    let child;
    try {
      child = spawn("/bin/sh", ["-c", command], { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (error) {
      resolve({ status: null, signal: null, error, timedOut, out: "" });
      return;
    }
    registerDetachedProcess(child.pid);
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, "SIGKILL"); // whole process group: test runners spawn children
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      unregisterDetachedProcess(child.pid);
      resolve({ status: null, signal: null, error, timedOut, out });
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      unregisterDetachedProcess(child.pid);
      resolve({ status, signal: timedOut ? null : signal, error: null, timedOut, out });
    });
  });
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.proof] runtime stream: also prove .seos/feature-map.json features in a browser
 * @returns verification; `proofDir` (local temp folder) holds `artifacts`, paths relative to it
 */
export async function runVerification(worktree, { base = "main", env = process.env, criteria = [], proof = false, launch, runtimeScope = null } = {}) {
  let headSha = null;
  try {
    headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();
  } catch {
    /* no commit yet */
  }
  let profile = loadVerifyProfile(worktree, base);
  // Acceptance checks come from the owner-approved plan, not the agent's branch.
  const checks = criteria
    .filter((c) => c?.id && typeof c.command === "string" && c.command.trim())
    .map((c) => ({ name: c.id, run: c.command, timeoutMs: 600_000, setup: false, criterion: c.id }));
  // Bans / boundaries / deprecated paths on added lines: no install needed, so it runs first.
  const policy = runPolicy(worktree, base);
  // Runtime streams must change runtime code; checked whether or not the repo has other policy.
  const bans = runtimeScope ? readBaseJson(worktree, base, ".seos/bans.json") : null;
  const runtime = runtimeScope ? runtimeChange(worktree, base, { scopeGlobs: runtimeScope, bans: bans?.invalid ? null : bans }) : null;
  const featureMap = proof ? readBaseJson(worktree, base, ".seos/feature-map.json") : null;
  if (!profile && !checks.length && !policy && !featureMap && !runtime) return { status: "not_configured", headSha, results: [], criteria: [] };
  profile ||= { commands: [], invalid: false };
  if (profile.invalid) {
    // A broken profile is missing infrastructure, never a pass.
    return {
      status: "env_failed",
      headSha,
      results: [{ name: "profile", command: ".seos/verify.json", exitCode: null, durationMs: 0, class: "environment", tail: "verify.json needs schema_version 1 and at least one command" }],
      criteria: [],
    };
  }
  const results = [policy, runtime].filter(Boolean);
  const artifacts = [];
  let dir = null;
  const proofDir = () => (dir ||= mkdtempSync(join(tmpdir(), "seos-proof-")));
  for (const c of results.some((r) => r.class === "environment") ? [] : [...profile.commands, ...checks]) {
    const t0 = Date.now();
    const r = await runCommand(c.run, { cwd: worktree, env: gateEnv(env), timeoutMs: c.timeoutMs });
    const timedOut = r.timedOut;
    let cls = classifyExit({ status: r.status, signal: r.signal, error: r.error, timedOut });
    if (c.setup && cls === "defect") cls = "environment";
    const out = `${r.out}${r.error ? `\n${r.error.message}` : ""}${timedOut ? `\ntimed out after ${c.timeoutMs / 1000}s` : ""}`;
    results.push({ name: c.name, command: c.run, exitCode: r.status ?? null, durationMs: Date.now() - t0, class: cls, tail: out.slice(-TAIL), ...(c.criterion ? { criterion: c.criterion } : {}) });
    if (c.artifacts?.length) {
      // Move proof out of the worktree at once, so no later commit can sweep it into the PR branch.
      const found = filesMatching(worktree, c.artifacts);
      for (const rel of found) {
        mkdirSync(dirname(join(proofDir(), rel)), { recursive: true });
        copyFileSync(join(worktree, rel), join(proofDir(), rel));
        artifacts.push(describeArtifact(proofDir(), rel, { command: c.name }));
      }
      dropUntracked(worktree, found);
    }
    if (cls === "environment") break; // later commands would fail the same way
  }
  if (featureMap && !results.some((r) => r.class === "environment")) {
    const p = featureMap.invalid
      ? { name: "proof", command: ".seos/feature-map.json", exitCode: null, durationMs: 0, class: "environment", tail: featureMap.invalid, artifacts: [] }
      : await runFeatureProof(worktree, { featureMap, env: gateEnv(env), launch, outDir: proofDir() });
    artifacts.push(...p.artifacts);
    const { artifacts: _a, ...entry } = p;
    results.push(entry);
  }
  const status = results.some((r) => r.class === "environment")
    ? "env_failed"
    : results.some((r) => r.class === "defect")
      ? "failed"
      : "passed";
  // Per criterion: passed / failed / not_run (an earlier environment failure stopped the run).
  const byId = new Map(results.filter((r) => r.criterion).map((r) => [r.criterion, r]));
  const criteriaOut = checks.map(({ criterion: id }) => {
    const r = byId.get(id);
    return { id, status: !r ? "not_run" : r.class === "passed" ? "passed" : r.class === "defect" ? "failed" : "env_failed", exitCode: r?.exitCode ?? null };
  });
  return { status, headSha, results, criteria: criteriaOut, artifacts, ...(dir ? { proofDir: dir } : {}) };
}

/** Fix-up prompt for the same implementer: only the failing commands and their output. */
export function verificationFixPrompt(v) {
  const failed = v.results.filter((r) => r.class === "defect");
  return [
    "VERIFICATION FAILED: the repository's required checks fail on your change. Fix the code (not the checks), commit, and stay within scope.",
    ...failed.map((r) => `\n$ ${r.command}  (exit ${r.exitCode})\n${r.tail.slice(-2000)}`),
  ].join("\n");
}
