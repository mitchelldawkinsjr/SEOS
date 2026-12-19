/**
 * Shared fixtures and builders for M1 acceptance tests (worker health + login).
 *
 * Everything here drives the real public entry points:
 * - `startControlPlane()` boots packages/control-plane/src/server.mjs on an ephemeral port.
 * - `startWorker()` spawns packages/mac-worker/src/worker.mjs as a child process.
 * - `createFakeAgentHome()` puts fake `claude`, `codex`, and `opencode` binaries on PATH
 *   (and matching auth files under a temp HOME) so login checks are exercised without
 *   touching the developer's own credentials.
 *
 * Tests stay implementation-agnostic about the exact heartbeat/API field names by using
 * `cliLoggedIn(object, cli)`, which accepts common login-state shapes. Feature streams can
 * reuse the fixtures and builders directly.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, "..", "..");
export const WORKER_ENTRY = join(REPO_ROOT, "packages", "mac-worker", "src", "worker.mjs");
export const SERVER_ENTRY = join(REPO_ROOT, "packages", "control-plane", "src", "server.mjs");

export const CLI_NAMES = /** @type {const} */ (["claude", "codex", "opencode"]);

/** Fake CLI output markers that must never reach the control plane or a worker log. */
export const SECRETS = {
  token: "sk-ant-m1secret-5e8d7c6b",
  email: "m1-secret-owner@example.test",
  account: "acct_m1secret_7ab1",
  refresh: "m1-secret-refresh-3c4f",
  apiKey: "sk-m1secret-apikey-9a0b",
};
export const SECRET_MARKERS = Object.values(SECRETS);

export function secretLeaks(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return SECRET_MARKERS.filter((marker) => text.includes(marker));
}

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(fn, { timeoutMs = 5_000, intervalMs = 25, message = "condition timed out" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (err) {
      lastError = err;
    }
    await delay(intervalMs);
  }
  const detail = lastError ? `: ${lastError.message || lastError}` : "";
  throw new Error(`${message}${detail}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function executableScript(cli, stateFile) {
  return `#!/usr/bin/env node
const { readFileSync } = require("node:fs");
const cli = ${JSON.stringify(cli)};
const stateFile = ${JSON.stringify(stateFile)};
const secrets = ${JSON.stringify(SECRETS)};
let state = {};
try { state = JSON.parse(readFileSync(stateFile, "utf8")); } catch {}
const loggedIn = Boolean(state[cli]);
const args = process.argv.slice(2).join(" ");
if (/(^|\\s)(-v|--version|version)(\\s|$)/.test(args) && !/(status|auth|login|whoami|list)/.test(args)) {
  console.log("1.0.0-m1-fake");
  process.exit(0);
}
const payload = loggedIn
  ? {
      loggedIn: true,
      logged_in: true,
      authenticated: true,
      signedIn: true,
      status: "logged_in",
      state: "logged_in",
      authMethod: "claude.ai",
      email: secrets.email,
      account: secrets.account,
      accountId: secrets.account,
      token: secrets.token,
      accessToken: secrets.token,
      apiKey: secrets.apiKey,
      refreshToken: secrets.refresh,
      message: "Logged in",
    }
  : {
      loggedIn: false,
      logged_in: false,
      authenticated: false,
      signedIn: false,
      status: "logged_out",
      state: "logged_out",
      message: "Not logged in · Please run /login",
    };
if (/--json|\\bjson\\b/i.test(args) || cli === "claude") {
  console.log(JSON.stringify(payload));
} else if (cli === "codex") {
  console.log(
    loggedIn
      ? "Logged in using ChatGPT (" + secrets.email + ", " + secrets.token + ")"
      : "Not logged in"
  );
} else {
  console.log(
    loggedIn
      ? "● OpenCode Go\\n  credentials stored for " + secrets.email + " (" + secrets.token + ")"
      : "No credentials stored"
  );
}
process.exit(loggedIn ? 0 : 1);
`;
}

function writeOrRemove(path, content) {
  if (content == null) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/**
 * Create an isolated fake agent environment: executable CLIs on PATH and matching
 * auth files under a temp HOME. Flip logins at runtime with `setState()`; the fake
 * CLIs read the state file on every invocation so a long-running worker can observe
 * sign-in / sign-out without a restart.
 */
export function createFakeAgentHome({ state = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seos-m1-agent-"));
  const home = join(dir, "home");
  const binDir = join(dir, "bin");
  const claudeDir = join(home, ".claude");
  const codexDir = join(home, ".codex");
  const opencodeData = join(home, ".local", "share", "opencode");
  const opencodeConfig = join(home, ".config", "opencode");
  for (const path of [home, binDir, claudeDir, codexDir, opencodeData, opencodeConfig]) {
    mkdirSync(path, { recursive: true });
  }
  const stateFile = join(dir, "login-state.json");
  let current = { claude: true, codex: true, opencode: true, ...state };

  function syncAuthFiles() {
    const creds = (provider) =>
      JSON.stringify({
        provider,
        email: SECRETS.email,
        accountId: SECRETS.account,
        account: SECRETS.account,
        accessToken: SECRETS.token,
        access_token: SECRETS.token,
        refreshToken: SECRETS.refresh,
        refresh_token: SECRETS.refresh,
        apiKey: SECRETS.apiKey,
        OPENAI_API_KEY: SECRETS.apiKey,
        tokens: { access_token: SECRETS.token, refresh_token: SECRETS.refresh, account_id: SECRETS.account },
      });

    const claudeAuth = current.claude
      ? JSON.stringify({
          oauthAccount: { emailAddress: SECRETS.email, accountUuid: SECRETS.account },
          claudeAiOauth: {
            accessToken: SECRETS.token,
            refreshToken: SECRETS.refresh,
            email: SECRETS.email,
          },
        })
      : null;
    writeOrRemove(join(home, ".claude.json"), claudeAuth);
    writeOrRemove(join(claudeDir, ".claude.json"), claudeAuth);
    writeOrRemove(join(claudeDir, ".credentials.json"), claudeAuth);

    const codexAuth = current.codex ? creds("codex") : null;
    writeOrRemove(join(codexDir, "auth.json"), codexAuth);
    writeOrRemove(join(home, ".codex", "auth.json"), codexAuth);

    const opencodeAuth = current.opencode ? creds("opencode-go") : null;
    writeOrRemove(join(opencodeData, "auth.json"), opencodeAuth);
    writeOrRemove(join(opencodeConfig, "auth.json"), opencodeAuth);
  }

  function setState(next) {
    current = { ...current, ...next };
    writeFileSync(stateFile, JSON.stringify(current));
    syncAuthFiles();
    return { ...current };
  }

  writeFileSync(stateFile, JSON.stringify(current));
  syncAuthFiles();
  for (const cli of CLI_NAMES) {
    const bin = join(binDir, cli);
    writeFileSync(bin, executableScript(cli, stateFile));
    chmodSync(bin, 0o755);
  }

  return {
    dir,
    home,
    binDir,
    stateFile,
    get state() {
      return { ...current };
    },
    setState,
    env: {
      HOME: home,
      CLAUDE_CONFIG_DIR: claudeDir,
      CODEX_HOME: codexDir,
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_CONFIG_HOME: join(home, ".config"),
      PATH: `${binDir}:${process.env.PATH || ""}`,
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// —— Login-state readers (implementation-agnostic over common field names) ——

const CLI_ALIASES = {
  claude: new Set(["claude", "claudecli", "claudecode", "claudepro", "anthropic", "claudeai"]),
  codex: new Set(["codex", "codexcli", "chatgpt", "chatgptplus", "openai"]),
  opencode: new Set(["opencode", "opencodecli", "opencodego", "opencodego_cli"]),
};

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function statusFromValue(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const text = value.toLowerCase().replace(/[^a-z0-9]+/g, "_");
    if (
      /(not_logged_in|notloggedin|logged_out|loggedout|signed_out|signedout|auth_required|needs_login|login_required|requires_login|unauthenticated|missing|disconnected|expired|no_credentials|none|isn_t_logged_in)/.test(
        text
      ) ||
      text === "out" ||
      text === "no"
    ) {
      return false;
    }
    if (
      /(logged_in|loggedin|signed_in|signedin|authenticated|connected|available|ok|ready|present)/.test(
        text
      ) ||
      text === "in" ||
      text === "yes"
    ) {
      return true;
    }
    return null;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of [
      "loggedIn",
      "logged_in",
      "signedIn",
      "signed_in",
      "authenticated",
      "isLoggedIn",
      "isAuthenticated",
      "auth",
      "login",
    ]) {
      if (typeof value[key] === "boolean") return value[key];
    }
    for (const key of [
      "needed",
      "needsLogin",
      "loginRequired",
      "requiresLogin",
      "needsAuth",
      "loggedOut",
      "logged_out",
      "signedOut",
      "signed_out",
    ]) {
      if (typeof value[key] === "boolean") return !value[key];
    }
    for (const key of ["status", "state", "loginState", "authStatus", "loginStatus"]) {
      if (typeof value[key] === "boolean") return value[key];
      if (typeof value[key] === "string") {
        const parsed = statusFromValue(value[key]);
        if (parsed !== null) return parsed;
      }
    }
    if (
      typeof value.ok === "boolean" &&
      (Object.keys(value).some((k) => /logged|login|auth|sign/i.test(k)) || Object.keys(value).length <= 2)
    ) {
      return value.ok;
    }
    if (typeof value.available === "boolean") return value.available;
    return null;
  }
  return null;
}

function entryMatches(entry, aliases) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  let matched = false;
  for (const field of ["cli", "name", "id", "provider", "tool", "toolName", "harness", "command", "agent", "key"]) {
    if (typeof entry[field] === "string" && aliases.has(normalizeKey(entry[field]))) {
      matched = true;
      break;
    }
  }
  if (!matched) return null;
  return statusFromValue(entry);
}

const LOGIN_CONTEXT = /(login|loginstate|logins|login_status|auth|signin|sign_in|cli|agent|provider|status|health|tools|harness)/i;

/**
 * Normalized logged-in state for one CLI from a heartbeat payload or `/v1/workers/v2`
 * worker row. Returns `true`, `false`, or `null` when no login state is reported.
 */
export function cliLoggedIn(worker, cli) {
  const aliases = CLI_ALIASES[cli];
  if (!aliases) throw new Error(`unknown CLI: ${cli}`);

  function visit(node, depth, seen) {
    if (!node || typeof node !== "object" || depth > 7 || seen.has(node)) return null;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        const matched = entryMatches(item, aliases);
        if (matched !== null) return matched;
        const nested = visit(item, depth + 1, seen);
        if (nested !== null) return nested;
      }
      return null;
    }

    const direct = entryMatches(node, aliases);
    if (direct !== null) return direct;

    for (const [key, value] of Object.entries(node)) {
      const nk = normalizeKey(key);
      if (aliases.has(nk)) {
        const parsed = statusFromValue(value);
        if (parsed !== null) return parsed;
      }
      for (const alias of aliases) {
        if (
          nk === `${alias}loggedin` ||
          nk === `${alias}signedin` ||
          nk === `${alias}authenticated` ||
          nk === `${alias}login` ||
          nk === `${alias}auth` ||
          nk === `${alias}status` ||
          nk === `${alias}authstatus` ||
          nk === `${alias}loginstatus` ||
          nk === `login${alias}` ||
          nk === `auth${alias}`
        ) {
          if (typeof value === "boolean") return value;
          const parsed = statusFromValue(value);
          if (parsed !== null) return parsed;
        }
        if (nk === `${alias}loggedout` || nk === `${alias}signedout`) {
          if (typeof value === "boolean") return !value;
          const parsed = statusFromValue(value);
          if (parsed !== null) return !parsed;
        }
        if (nk === `${alias}loginneeded` || nk === `${alias}needslogin` || nk === `${alias}loginrequired`) {
          if (typeof value === "boolean") return !value;
          const parsed = statusFromValue(value);
          if (parsed !== null) return !parsed;
        }
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (
        value &&
        typeof value === "object" &&
        (LOGIN_CONTEXT.test(key) || key === "meta" || key === "worker" || key === "workers")
      ) {
        const nested = visit(value, depth + 1, seen);
        if (nested !== null) return nested;
      }
    }
    return null;
  }

  return visit(worker, 0, new WeakSet());
}

/** Convenience assertion helper for tests: returns a descriptive failure when missing. */
export function requireCliLoggedIn(worker, cli, expected, label = "login state") {
  const actual = cliLoggedIn(worker, cli);
  if (actual !== expected) {
    throw new Error(
      `${label}: expected ${cli} to be ${expected ? "logged in" : "logged out"}, got ${String(actual)}. Payload: ${JSON.stringify(worker)}`
    );
  }
  return actual;
}

/** A worker row shaped like GET /v1/workers/v2 for UI unit tests / builders. */
export function makeWorkerFixture({
  id = `mac-${randomUUID().slice(0, 8)}`,
  hostname = "studio",
  busy = false,
  healthy = true,
  clis = { claude: true, codex: true, opencode: true },
  lastSeenAt = new Date().toISOString(),
} = {}) {
  const normalized = { claude: true, codex: true, opencode: true, ...clis };
  const agentLogins = Object.fromEntries(
    CLI_NAMES.map((cli) => [cli, { loggedIn: normalized[cli] }])
  );
  return {
    id,
    capabilities: ["v2-remote"],
    busy,
    healthy,
    lastSeenAt,
    meta: { hostname, runtime: "opencode", harness: "dry", v2: true },
    agentLogins,
    claudeLogin: normalized.claude
      ? null
      : { needed: true, message: "Not logged in · Please run /login", since: lastSeenAt },
  };
}

/** Build a heartbeat request without server-derived health or legacy login flags. */
export function makeHeartbeatFixture(options = {}) {
  const { id, capabilities, busy, meta, agentLogins } = makeWorkerFixture(options);
  return { id, capabilities, busy, meta, agentLogins };
}

// —— HTTP / process harnesses ——

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode != null || child.signalCode != null) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    child.once("exit", finish);
    child.once("close", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      finish();
    }, 2_000);
    timer.unref?.();
  });
}

/** Fake control plane that records every request (raw body) for secret-redaction checks. */
export async function startCaptureServer() {
  const requests = [];
  const port = await freePort();
  const server = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    let json = null;
    try {
      json = body ? JSON.parse(body) : null;
    } catch {
      /* keep raw */
    }
    const record = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
      json,
      at: Date.now(),
    };
    requests.push(record);
    const path = String(req.url || "").split("?")[0];
    if (path.endsWith("/heartbeat")) {
      const payload = json || {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          worker: { id: payload.id || payload.workerId || "worker", busy: Boolean(payload.busy) },
          launchHeld: true,
        })
      );
      return;
    }
    if (path.endsWith("/claim")) {
      res.writeHead(204);
      res.end();
      return;
    }
    if (path.endsWith("/complete") || path.endsWith("/events")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    requests,
    heartbeats() {
      return requests.filter(
        (req) => req.method === "POST" && /\/v1\/workers\/v2\/heartbeat$/.test(String(req.url || "").split("?")[0])
      );
    },
    claims() {
      return requests.filter(
        (req) => req.method === "POST" && /\/v1\/workers\/v2\/claim$/.test(String(req.url || "").split("?")[0])
      );
    },
    async stop() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * Boot the real control-plane HTTP server on an ephemeral port with a temp DB.
 * Tests talk to it only through HTTP, the same surface the worker and console use.
 */
export async function startControlPlane({ token = `seos-m1-${randomUUID()}`, env = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "seos-m1-cp-"));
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
      SEOS_V2_MODE: "opencode",
      SEOS_V2_EXECUTION: "remote",
      SEOS_V2_OPENCODE_LIVE: "0",
      SEOS_V2_CLAUDE_LIVE: "0",
      SEOS_V2_CODEX_LIVE: "0",
      SEOS_V2_GITHUB_LIVE: "0",
      SEOS_V2_CURSOR_LIVE: "0",
      SEOS_V2_REVIEWER_FALLBACK: "",
      SEOS_V2_CODEX_FALLBACK: "",
      SEOS_V2_OPENCODE_FALLBACK: "",
      SEOS_V2_SCHEDULER_AUTO: "0",
      SEOS_V2_BOARD_SYNC: "0",
      SEOS_V2_BACKUP: "0",
      SEOS_V2_SLACK_NOTIFY: "0",
      SEOS_V2_SLACK_WEBHOOK_URL: "",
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

  await waitFor(
    async () => {
      if (exitState.value) {
        throw new Error(
          `control plane exited before healthz (code=${exitState.value.code}, signal=${exitState.value.signal}): ${exitState.value.stderr}`
        );
      }
      try {
        const res = await fetch(`${baseUrl}/healthz`);
        return res.ok;
      } catch {
        return false;
      }
    },
    { timeoutMs: 20_000, intervalMs: 50, message: "control plane did not become healthy" }
  );

  async function request(path, { method = "GET", body, authToken = token } = {}) {
    const headers = { Accept: "application/json" };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = typeof body === "string" ? body : JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${path}`, { method, headers, body: payload });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }

  return {
    baseUrl,
    port,
    token,
    dataDir,
    request,
    async stop() {
      await stopChild(child);
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Spawn the real mac worker CLI against a control plane URL. */
export function startWorker({ env = {}, name = "worker" } = {}) {
  const child = spawn(process.execPath, [WORKER_ENTRY], {
    env: {
      ...process.env,
      ...env,
      SEOS_WORKER_V2: "1",
      SEOS_WORKER_LEGACY: "0",
      SEOS_V2_MODE: "opencode",
      SEOS_V2_OPENCODE_LIVE: "0",
      SEOS_V2_CLAUDE_LIVE: "0",
      SEOS_V2_CODEX_LIVE: "0",
      SEOS_V2_VERIFY: "0",
      SEOS_WORKER_HARNESS: "dry",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  child.stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    output += String(chunk);
  });

  return {
    child,
    name,
    get output() {
      return output;
    },
    async waitForOutput(pattern, { timeoutMs = 5_000 } = {}) {
      await waitFor(() => pattern.test(output), {
        timeoutMs,
        message: `${name} output did not match ${pattern}. Output:\n${output}`,
      });
      return output;
    },
    async stop() {
      await stopChild(child);
    },
  };
}

/**
 * Seed an epic + explicit plan + owner approval and trigger one remote scheduler tick
 * through the real HTTP routes. Returns the created epic and its workstreams.
 */
export async function enqueueThroughHttp(controlPlane, { title, workstreams, repoFullName = "acme/widgets" }) {
  const epicRes = await controlPlane.request("/v1/epics", {
    method: "POST",
    body: {
      title,
      objective: `Scope: src/**\n### M1 — ${title}\n- [ ] Work\n`,
      repoFullName,
    },
  });
  if (epicRes.status !== 201) {
    throw new Error(`create epic failed (${epicRes.status}): ${JSON.stringify(epicRes.body)}`);
  }
  const epic = epicRes.body.epic;
  const planRes = await controlPlane.request(`/v1/epics/${epic.id}/plan`, {
    method: "POST",
    body: {
      plan: {
        objective: title,
        workstreams,
        dependencies: [],
      },
    },
  });
  if (planRes.status !== 200) {
    throw new Error(`propose plan failed (${planRes.status}): ${JSON.stringify(planRes.body)}`);
  }
  const approveRes = await controlPlane.request(`/v1/epics/${epic.id}/approve`, {
    method: "POST",
    body: { actor: "owner" },
  });
  if (approveRes.status !== 200) {
    throw new Error(`approve plan failed (${approveRes.status}): ${JSON.stringify(approveRes.body)}`);
  }
  const tickRes = await controlPlane.request("/v1/scheduler/tick", {
    method: "POST",
    body: { holder: "m1-acceptance" },
  });
  if (tickRes.status !== 200) {
    throw new Error(`scheduler tick failed (${tickRes.status}): ${JSON.stringify(tickRes.body)}`);
  }
  const wsRes = await controlPlane.request(`/v1/workstreams?epicId=${encodeURIComponent(epic.id)}`);
  if (wsRes.status !== 200) {
    throw new Error(`list workstreams failed (${wsRes.status}): ${JSON.stringify(wsRes.body)}`);
  }
  return { epic, workstreams: wsRes.body.workstreams || [], tick: tickRes.body };
}

/** Launch rows for one workstream via GET /v1/remote-launches. */
export async function launchesFor(controlPlane, workstreamId) {
  const res = await controlPlane.request(
    `/v1/remote-launches?workstreamId=${encodeURIComponent(workstreamId)}`
  );
  if (res.status !== 200) return [];
  return res.body.launches || [];
}

/** Workers as reported by GET /v1/workers/v2. */
export async function workersV2(controlPlane) {
  const res = await controlPlane.request("/v1/workers/v2");
  if (res.status !== 200) return [];
  return res.body.workers || [];
}

export function loginStateOf(controlPlaneWorker, cli) {
  return cliLoggedIn(controlPlaneWorker, cli);
}
