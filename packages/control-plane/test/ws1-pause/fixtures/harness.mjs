/**
 * Helpers for WS1 pause tests: a real control-plane HTTP server whose store has
 * WS1 pause support installed, plus a spawned worker running the pause watcher.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMockGithubAdapter } from "@seos/github-adapter";
import { createV2Router } from "../../../src/v2/routes.mjs";
import { installPauseSupport } from "../../../src/ws1-pause/index.mjs";
import { isProcessAlive, killPid, sleep, waitFor } from "../../v2/fixtures/m1.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PAUSE_WORKER_SCRIPT = join(HERE, "pause-worker.mjs");
export const TEST_TOKEN = "ws1-pause-token";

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

/** Real createV2Router + installPauseSupport over HTTP, matching server.mjs. */
export async function startPauseServer(t, { token = TEST_TOKEN } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "seos-ws1-server-"));
  const github = createMockGithubAdapter();
  const router = createV2Router({ dataDir, github });
  installPauseSupport(router.store);

  const server = createServer(async (req, res) => {
    const send = (_res, status, json) => {
      if (status === 204) {
        res.writeHead(204);
        res.end();
        return true;
      }
      const text = JSON.stringify(json ?? {});
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
      });
      res.end(text);
      return true;
    };
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/healthz") {
        return send(res, 200, { ok: true, service: "seos-control-plane", v2: true });
      }
      if (token && req.headers.authorization !== `Bearer ${token}`) {
        return send(res, 401, { error: "unauthorized" });
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      let body = {};
      if (raw.length) {
        try {
          body = JSON.parse(raw.toString("utf8"));
        } catch {
          return send(res, 400, { error: "invalid JSON body" });
        }
      }
      const handled = await router.handle(req, res, {
        pathname: url.pathname,
        send,
        readBody: async () => body,
        rawBody: raw,
      });
      if (handled === null) send(res, 404, { error: "not found" });
    } catch (err) {
      send(res, err?.status || 500, {
        error: err?.message || String(err),
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });

  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolveClose) => {
      server.closeAllConnections?.();
      server.close(() => resolveClose());
    });
    try {
      router.store.close();
    } catch {
      /* already closed */
    }
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function request(method, path, body, { authToken = token } = {}) {
    const headers = {};
    if (authToken) headers.authorization = `Bearer ${authToken}`;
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
    { timeoutMs: 10_000, message: "pause test server did not become healthy" }
  );

  return { url, dataDir, router, store: router.store, request };
}

/** Spawn the test worker wired with the WS1 pause watcher. */
export async function startPauseWorker(
  t,
  {
    url,
    token = TEST_TOKEN,
    repoFullName,
    repoPath,
    worktreeRoot,
    fakeBin,
    fakeGhDir,
    agentEnv = {},
    env = {},
    workerId = "mac-ws1-test",
  } = {}
) {
  const logs = [];
  const child = spawn(process.execPath, [PAUSE_WORKER_SCRIPT], {
    env: {
      ...process.env,
      CONTROL_PLANE_URL: url,
      CONTROL_PLANE_TOKEN: token,
      SEOS_WORKER_ID: workerId,
      SEOS_WORKER_REPOS: `${repoFullName}:${repoPath}`,
      SEOS_WORKTREE_ROOT: worktreeRoot,
      SEOS_V2_MODE: "opencode",
      SEOS_V2_OPENCODE_LIVE: "1",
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
    await stopChild(child, "pause worker", logs);
  });
  return { child, logs, workerId };
}

export { sleep, waitFor };
