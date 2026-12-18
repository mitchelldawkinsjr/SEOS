/**
 * Shared fixtures and builders for the M1 acceptance tests (pause stops the agent,
 * Restore brings back a cancelled stream). Feature streams extend these helpers
 * instead of adding another test harness.
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMockGithubAdapter } from "@seos/github-adapter";
import { createV2Router } from "../../../src/v2/routes.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "../../../../..");
export const M1_TOKEN = "m1-acceptance-token";
export const DEFAULT_WORKER_ID = "mac-m1-test";

export function tempDir(t, prefix = "seos-m1-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate, { timeoutMs = 5_000, intervalMs = 50, message = "condition timed out" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() >= deadline) {
      const detail = lastError ? ` (${lastError.message})` : "";
      throw new Error(`${message}${detail}`);
    }
    await sleep(intervalMs);
  }
}

export function withEnv(vars, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === "function") return result.finally(restore);
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

export function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function createGitRepoWithOrigin(t, { repoFullName = "acme/widgets" } = {}) {
  const dir = tempDir(t, "seos-m1-git-");
  const origin = join(dir, "origin.git");
  runGit(dir, ["init", "--bare", "-q", origin]);
  const repo = join(dir, "widgets");
  mkdirSync(repo, { recursive: true });
  runGit(repo, ["init", "-q", "-b", "main"]);
  runGit(repo, ["config", "user.email", "m1@example.test"]);
  runGit(repo, ["config", "user.name", "M1 Acceptance"]);
  writeFileSync(join(repo, "README.md"), "# widgets\n");
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "-q", "-m", "initial commit"]);
  runGit(repo, ["remote", "add", "origin", origin]);
  runGit(repo, ["push", "-q", "-u", "origin", "main"]);
  return { dir, repo, origin, repoFullName };
}

/** A fake OpenCode CLI: the first agent run commits work then stays alive awaiting a signal. */
export function writeFakeOpencode(binDir) {
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, "opencode");
  const script = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("fake-opencode 1.0.0");
  process.exit(0);
}
if (args[0] === "models") {
  console.log("opencode/deepseek-v4.1-flash-free\\nopencode-go/glm-5.3\\nopencode-go/deepseek-v4.1-flash");
  process.exit(0);
}
if (args[0] !== "run") {
  console.log("ok");
  process.exit(0);
}
const counterFile = process.env.FAKE_AGENT_COUNTER_FILE;
const n = existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8")) + 1 : 1;
writeFileSync(counterFile, String(n));
if (process.env.FAKE_AGENT_PID_FILE) writeFileSync(process.env.FAKE_AGENT_PID_FILE, String(process.pid));
writeFileSync(join(process.cwd(), "agent-work-" + n + ".txt"), "work " + n + "\\n");
execFileSync("git", ["add", "-A"], { cwd: process.cwd() });
execFileSync("git", ["commit", "-q", "-m", "agent work " + n], { cwd: process.cwd() });
if (process.env.FAKE_AGENT_READY_FILE) writeFileSync(process.env.FAKE_AGENT_READY_FILE, "ready");
console.log(JSON.stringify({ type: "text", part: { text: "agent working " + n } }));
const hangs = Number(process.env.FAKE_AGENT_HANG_RUNS || "1");
if (n <= hangs) {
  setInterval(() => {}, 60_000);
} else {
  console.log(JSON.stringify({ type: "result", subtype: "success", result: "done", usage: { output_tokens: 5 } }));
  process.exit(0);
}
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return bin;
}

/** Minimal fake `gh` for the worker's GitHub preflight and draft-PR handoff. */
export function writeFakeGh(binDir) {
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, "gh");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv[0] === "pr" && argv[1] === "list" && argv.includes("--state") && argv[argv.indexOf("--state") + 1] === "merged") {
  console.log("[]");
  process.exit(0);
}
if (argv[0] === "pr" && argv[1] === "list") {
  console.log("[]");
  process.exit(0);
}
if (argv[0] === "pr" && argv[1] === "create") {
  console.log("https://github.com/acme/widgets/pull/101");
  process.exit(0);
}
if (argv[0] === "pr" && argv[1] === "view") {
  console.log(JSON.stringify({ headRefOid: "0".repeat(40), statusCheckRollup: [] }));
  process.exit(0);
}
console.log("[]");
process.exit(0);
`
  );
  chmodSync(bin, 0o755);
  return binDir;
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

function stopChild(child, label, logs = []) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveStop) => {
    let timer = null;
    const done = () => {
      if (timer) clearTimeout(timer);
      resolveStop();
    };
    child.once("exit", done);
    try {
      child.kill("SIGTERM");
    } catch {
      done();
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      done();
    }, 3_000);
    timer.unref?.();
  }).catch(() => {
    if (logs.length) console.error(`${label} cleanup failed`);
  });
}

export async function createM1Router(t) {
  const dir = tempDir(t, "seos-m1-router-");
  const dbPath = join(dir, "seos-v2.sqlite");
  const github = createMockGithubAdapter();
  const router = createV2Router({ dataDir: dir, github });
  const store = router.store;
  let closed = false;
  t.after(() => {
    if (closed) return;
    closed = true;
    try {
      store.close();
    } catch {
      /* already closed */
    }
  });

  async function call(method, path, body = {}) {
    const url = new URL(path, "http://m1.test");
    let out = null;
    await router.handle(
      { method, url: path, headers: {} },
      {},
      {
        pathname: url.pathname,
        readBody: async () => body,
        send: (_res, status, json) => {
          out = { status, json };
          return true;
        },
      }
    );
    if (!out) throw new Error(`route not handled: ${method} ${path}`);
    return out;
  }

  async function seed({
    title = "M1 stream",
    objective = "M1 acceptance objective",
    repoFullName = "acme/widgets",
    workstreams,
    dependencies = [],
  } = {}) {
    const streams = workstreams || [
      { key: "A", title: "Stream A", role: "implementer", scopeGlobs: ["src/**"] },
    ];
    const created = await call("POST", "/v1/epics", { title, objective, repoFullName });
    if (created.status >= 400) {
      throw new Error(`createEpic failed (${created.status}): ${JSON.stringify(created.json)}`);
    }
    const epicId = created.json.epic.id;
    const planned = await call("POST", `/v1/epics/${epicId}/plan`, {
      plan: { objective, workstreams: streams, dependencies },
    });
    if (planned.status >= 400) {
      throw new Error(`proposePlan failed (${planned.status}): ${JSON.stringify(planned.json)}`);
    }
    const approved = await call("POST", `/v1/epics/${epicId}/approve`, { actor: "owner" });
    if (approved.status >= 400) {
      throw new Error(`approvePlan failed (${approved.status}): ${JSON.stringify(approved.json)}`);
    }
    const listed = await call("GET", `/v1/workstreams?epicId=${encodeURIComponent(epicId)}`);
    const rows = listed.json.workstreams || [];
    const byKey = Object.fromEntries(rows.map((row) => [row.key, row]));
    return {
      epicId,
      epic: created.json.epic,
      workstreams: rows,
      byKey,
      ws: byKey.A || rows[0],
      repoFullName,
    };
  }

  async function queueRemoteLaunch(ws, { workerId = DEFAULT_WORKER_ID, intent = {}, runRef = null } = {}) {
    await call("POST", "/v1/workers/v2/heartbeat", {
      id: workerId,
      capabilities: ["v2-remote"],
      busy: false,
    });
    const claim = store.claimWorkstream(ws.id, { holder: workerId });
    const branch = intent.branch || `seos/${ws.key}-${String(ws.id).slice(-8)}`;
    const launch = store.enqueueRemoteLaunch({
      workstreamId: ws.id,
      epicId: ws.epicId,
      correlationId: claim.correlationId,
      leaseId: claim.leaseId,
      attemptId: claim.attemptId,
      intent: {
        repo: "acme/widgets",
        role: ws.role || "implementer",
        workstreamId: ws.id,
        workstreamKey: ws.key,
        branch,
        scopeGlobs: ws.scopeGlobs,
        prompt: "M1 acceptance task",
        ...intent,
      },
    });
    const claimed = await call("POST", "/v1/workers/v2/claim", {
      workerId,
      capabilities: ["v2-remote"],
      repos: ["acme/widgets"],
    });
    if (claimed.status >= 400 || !claimed.json?.launch) {
      throw new Error(`claimRemoteLaunch failed (${claimed.status}): ${JSON.stringify(claimed.json)}`);
    }
    if (runRef) store.reconcileLaunch(claim.correlationId, { discoveredRunRef: runRef });
    return { claim, launch: claimed.json.launch, branch };
  }

  return {
    dir,
    dbPath,
    router,
    store,
    github,
    call,
    seed,
    queueRemoteLaunch,
  };
}

export async function startM1Server(t, { env = {} } = {}) {
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), "seos-m1-server-"));
  const logs = [];
  const child = spawn(process.execPath, [join(REPO_ROOT, "packages/control-plane/src/server.mjs")], {
    env: {
      ...process.env,
      PORT: String(port),
      SEOS_DATA_DIR: dataDir,
      CONTROL_PLANE_TOKEN: M1_TOKEN,
      SEOS_V2_ENABLED: "1",
      SEOS_V2_EXECUTION: "remote",
      SEOS_V2_MODE: "opencode",
      SEOS_V2_OPENCODE_LIVE: "1",
      SEOS_V2_VERIFY: "0",
      SEOS_V2_SCHEDULER_AUTO: "0",
      SEOS_V2_BOARD_SYNC: "0",
      SEOS_V2_SLACK_NOTIFY: "0",
      SEOS_V2_BACKUP: "0",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => logs.push(chunk.toString()));
  child.stderr.on("data", (chunk) => logs.push(chunk.toString()));
  t.after(async () => {
    await stopChild(child, "control plane", logs);
    rmSync(dataDir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${port}`;

  async function request(method, path, body, { token = M1_TOKEN } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${url}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json, text };
  }

  await waitFor(
    async () => {
      try {
        const res = await fetch(`${url}/healthz`);
        return res.ok;
      } catch {
        return false;
      }
    },
    {
      timeoutMs: 15_000,
      intervalMs: 100,
      message: `control plane did not become healthy: ${logs.join("").slice(-2000)}`,
    }
  );

  return { url, dataDir, child, logs, request };
}

export function isProcessAlive(pid) {
  if (!pid || !Number.isFinite(Number(pid))) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function killPid(pid) {
  try {
    process.kill(Number(pid), "SIGKILL");
  } catch {
    /* already gone */
  }
}

export async function startM1Worker(
  t,
  {
    url,
    token = M1_TOKEN,
    repoFullName,
    repoPath,
    worktreeRoot,
    fakeBin,
    fakeGhDir,
    agentEnv = {},
    env = {},
    workerId = DEFAULT_WORKER_ID,
  }
) {
  const logs = [];
  const child = spawn(process.execPath, [join(REPO_ROOT, "packages/mac-worker/src/worker.mjs")], {
    env: {
      ...process.env,
      CONTROL_PLANE_URL: url,
      CONTROL_PLANE_TOKEN: token,
      SEOS_WORKER_ID: workerId,
      SEOS_WORKER_V2: "1",
      SEOS_WORKER_LEGACY: "0",
      SEOS_WORKER_REPOS: `${repoFullName}:${repoPath}`,
      SEOS_WORKTREE_ROOT: worktreeRoot,
      SEOS_V2_MODE: "opencode",
      SEOS_V2_OPENCODE_LIVE: "1",
      SEOS_V2_CLAUDE_LIVE: "0",
      SEOS_V2_CODEX_LIVE: "0",
      SEOS_V2_VERIFY: "0",
      SEOS_OPENCODE_BIN: fakeBin,
      SEOS_HEARTBEAT_MS: "300",
      SEOS_POLL_MS: "80",
      PATH: `${fakeGhDir}:${process.env.PATH || ""}`,
      ...agentEnv,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => logs.push(chunk.toString()));
  child.stderr.on("data", (chunk) => logs.push(chunk.toString()));
  t.after(async () => {
    if (agentEnv.FAKE_AGENT_PID_FILE && existsSync(agentEnv.FAKE_AGENT_PID_FILE)) {
      const pid = Number(readFileSync(agentEnv.FAKE_AGENT_PID_FILE, "utf8").trim());
      if (isProcessAlive(pid)) killPid(pid);
    }
    await stopChild(child, "worker", logs);
  });
  return { child, logs, workerId };
}

export function readAuditLog(store) {
  const rows = store.db
    .prepare(
      `SELECT id, org_id, actor, action, details_json, created_at
       FROM audit_log ORDER BY created_at ASC, rowid ASC`
    )
    .all();
  return rows.map((row) => {
    let details = null;
    try {
      details = JSON.parse(row.details_json);
    } catch {
      details = row.details_json;
    }
    return {
      id: row.id,
      orgId: row.org_id,
      actor: row.actor,
      action: row.action,
      details,
      createdAt: row.created_at,
    };
  });
}
