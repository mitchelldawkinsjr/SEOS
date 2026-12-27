import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeEpicInput } from "./builders.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = join(
  HERE,
  "..",
  "..",
  "..",
  "control-plane",
  "src",
  "server.mjs",
);

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(baseUrl, child, exitState) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (exitState.value) {
      const { code, signal, stderr } = exitState.value;
      throw new Error(
        `control plane exited before health check (code=${code}, signal=${signal}): ${stderr}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) return;
    } catch {
      /* server socket is not listening yet */
    }
    await delay(50);
  }
  throw new Error(`control plane did not become healthy at ${baseUrl}`);
}

/**
 * Boot the real control-plane HTTP server on an ephemeral port with a temp DB.
 * Tests talk to it only through HTTP, the same surface the console uses.
 */
export async function startControlPlane({ token = `seos-${randomUUID()}`, env = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "seos-console-ac-"));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const exitState = { value: null };
  let stderr = "";

  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      ...process.env,
      PORT: String(port),
      SEOS_DATA_DIR: dataDir,
      SEOS_V2_DB: join(dataDir, "seos-v2.sqlite"),
      SEOS_V2_BACKUP_DIR: join(dataDir, "backups"),
      CONTROL_PLANE_TOKEN: token,
      SEOS_V2_MODE: "mock",
      SEOS_V2_GITHUB_LIVE: "0",
      SEOS_V2_CURSOR_LIVE: "0",
      SEOS_V2_SCHEDULER_AUTO: "0",
      SEOS_V2_BOARD_SYNC: "0",
      SEOS_V2_BACKUP: "0",
      SEOS_V2_SLACK_WEBHOOK_URL: "",
      SEOS_V2_SLACK_NOTIFY: "0",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  child.on("exit", (code, signal) => {
    exitState.value = { code, signal, stderr };
  });

  await waitForHealth(baseUrl, child, exitState);

  async function request(path, { method = "GET", body, authToken = token } = {}) {
    const headers = { Accept: "application/json" };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    const init = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = typeof body === "string" ? body : JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${path}`, init);
    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: res.status, body: parsed };
  }

  async function createEpic(overrides = {}) {
    const input = makeEpicInput(overrides);
    const res = await request("/v1/epics", { method: "POST", body: input });
    if (res.status !== 201) {
      throw new Error(`POST /v1/epics failed (${res.status}): ${JSON.stringify(res.body)}`);
    }
    return res.body?.epic ?? res.body;
  }

  async function stop() {
    if (exitState.value === null) {
      child.kill("SIGTERM");
      const deadline = Date.now() + 5_000;
      while (exitState.value === null && Date.now() < deadline) {
        await delay(25);
      }
      if (exitState.value === null) {
        child.kill("SIGKILL");
        await new Promise((resolve) => child.once("exit", resolve));
      }
    }
    rmSync(dataDir, { recursive: true, force: true });
  }

  return {
    baseUrl,
    token,
    dataDir,
    request,
    createEpic,
    stop,
  };
}
