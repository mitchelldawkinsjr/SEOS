/**
 * M1 acceptance tests — WS3 worker health strip.
 *
 * Written verification-first and skipped with test.skip until WS3 lands; feature streams
 * remove `.skip` while enabling it. Drives the real control-plane HTTP API, the real
 * mac-worker CLI, the real console API client and the real exported WorkerStrip component.
 * Names carry AC-001.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  cliLoggedIn,
  createFakeAgentHome,
  requireCliLoggedIn,
  secretLeaks,
  startControlPlane,
  startWorker,
  waitFor,
  workersV2,
} from "../../../../test/m1/fixtures.mjs";
import { loadWorkerStripHarness } from "./worker-strip-harness.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONSOLE_SRC = join(HERE, "..", "..", "src");

function visibleText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function allCssFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...allCssFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".css")) out.push(full);
  }
  return out;
}

function maxWidthMediaBlocks(css) {
  const blocks = [];
  const re = /@media\s*\(max-width:\s*(\d+)px\)\s*\{/g;
  let match;
  while ((match = re.exec(css))) {
    let depth = 1;
    let index = re.lastIndex;
    for (; index < css.length && depth > 0; index += 1) {
      if (css[index] === "{") depth += 1;
      else if (css[index] === "}") depth -= 1;
    }
    blocks.push({ maxWidth: Number(match[1]), body: css.slice(re.lastIndex, index - 1) });
  }
  return blocks;
}

test.skip(
  "AC-001 WS3: worker health strip renders each worker from /v1/workers/v2 with online, busy, login state and last seen",
  async () => {
    const cp = await startControlPlane();
    const agentA = createFakeAgentHome({
      state: { claude: true, codex: true, opencode: true },
    });
    const agentB = createFakeAgentHome({
      state: { claude: false, codex: true, opencode: true },
    });
    const workerA = startWorker({
      name: "console-worker-a",
      env: {
        ...agentA.env,
        CONTROL_PLANE_URL: cp.baseUrl,
        CONTROL_PLANE_TOKEN: cp.token,
        SEOS_WORKER_ID: "mac-m1-strip-a",
        SEOS_HEARTBEAT_MS: "300",
        SEOS_POLL_MS: "100000",
      },
    });
    const workerB = startWorker({
      name: "console-worker-b",
      env: {
        ...agentB.env,
        CONTROL_PLANE_URL: cp.baseUrl,
        CONTROL_PLANE_TOKEN: cp.token,
        SEOS_WORKER_ID: "mac-m1-strip-b",
        SEOS_HEARTBEAT_MS: "300",
        SEOS_POLL_MS: "100000",
      },
    });
    const harness = await loadWorkerStripHarness();
    const previousFetch = globalThis.fetch;
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

    try {
      const apiWorkers = await waitFor(
        async () => {
          const workers = await workersV2(cp);
          const a = workers.find((w) => w.id === "mac-m1-strip-a");
          const b = workers.find((w) => w.id === "mac-m1-strip-b");
          if (!a || !b) return null;
          if (cliLoggedIn(a, "claude") !== true || cliLoggedIn(b, "claude") !== false) return null;
          return workers;
        },
        {
          timeoutMs: 8_000,
          message: "GET /v1/workers/v2 did not expose both workers' login states",
        }
      );

      const a = apiWorkers.find((w) => w.id === "mac-m1-strip-a");
      const b = apiWorkers.find((w) => w.id === "mac-m1-strip-b");
      requireCliLoggedIn(a, "claude", true, "strip fixture signed-in worker");
      requireCliLoggedIn(b, "claude", false, "strip fixture signed-out worker");

      const now = Date.now();
      const clone = (worker, overrides) => ({
        ...worker,
        ...overrides,
        meta: { ...(worker.meta || {}), ...(overrides.meta || {}) },
      });
      const stripPayload = {
        workers: [
          clone(a, {
            id: "mac-m1-strip-a",
            meta: { hostname: "studio-alpha" },
            busy: false,
            healthy: true,
            lastSeenAt: new Date(now - 5 * 60_000).toISOString(),
          }),
          clone(a, {
            id: "mac-m1-strip-busy",
            meta: { hostname: "studio-busy" },
            busy: true,
            healthy: true,
            lastSeenAt: new Date(now - 30_000).toISOString(),
          }),
          clone(b, {
            id: "mac-m1-strip-b",
            meta: { hostname: "studio-out" },
            busy: false,
            healthy: true,
            lastSeenAt: new Date(now - 2 * 60_000).toISOString(),
          }),
        ],
      };

      const html = harness.render(stripPayload);
      const text = visibleText(html);

      assert.match(text, /studio-alpha|mac-m1-strip-a/, "idle worker is shown");
      assert.match(text, /studio-busy|mac-m1-strip-busy/, "busy worker is shown");
      assert.match(text, /studio-out|mac-m1-strip-b/, "logged-out worker is shown");
      assert.match(text, /online|idle|ready/i, "online/idle state is visible");
      assert.match(text, /busy/i, "busy state is visible");
      assert.match(
        text,
        /(logged[\s_-]?in|signed[\s_-]?in|authenticated)/i,
        "a worker whose CLIs are signed in shows as logged in"
      );
      assert.match(
        text,
        /(logged[\s_-]?out|not[\s_-]?logged[\s_-]?in|signed[\s_-]?out|login[\s_-]?(needed|required)|claude login needed)/i,
        "a worker with a signed-out CLI shows as logged out"
      );
      assert.match(text, /(last seen|ago|never)/i, "last seen is visible");
      assert.deepEqual(secretLeaks(html), [], "strip must not render CLI credentials/account details");

      // The strip's API client must read the same /v1/workers/v2 endpoint the test fetched.
      const requested = [];
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: {
          __SEOS__: { apiUrl: "http://127.0.0.1:1", token: "m1-test-token" },
          dispatchEvent() {},
        },
      });
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        writable: true,
        value: { getItem: () => "", setItem() {}, removeItem() {} },
      });
      globalThis.fetch = async (url) => {
        requested.push(String(url));
        return {
          status: 200,
          ok: true,
          async text() {
            return JSON.stringify({ workers: apiWorkers });
          },
        };
      };
      try {
        const response = await harness.getWorkersV2();
        assert.equal(response.data.workers.length, apiWorkers.length);
        assert.equal(requested.at(-1), "http://127.0.0.1:1/v1/workers/v2");
      } finally {
        globalThis.fetch = previousFetch;
      }
    } finally {
      harness.dispose();
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
      else delete globalThis.window;
      if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
      else delete globalThis.localStorage;
      await workerA.stop();
      await workerB.stop();
      await cp.stop();
      agentA.cleanup();
      agentB.cleanup();
    }
  }
);

test.skip(
  "AC-001 WS3: worker health strip wraps and avoids fixed phone-width overflow",
  () => {
    const css = allCssFiles(CONSOLE_SRC)
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    const workerRules = [
      ...css.matchAll(/([^{}]*\.worker-(?:strip|chip|name|dot|login|pop|health)[^{}]*)\{([^}]*)\}/gi),
    ];
    assert.ok(workerRules.length > 0, "worker strip CSS rules must exist");

    const workerCss = workerRules.map((match) => match[2]).join("\n");
    assert.match(
      workerCss,
      /(flex-wrap\s*:\s*wrap|overflow-x\s*:\s*auto|grid-template-columns|flex-direction\s*:\s*column|display\s*:\s*grid)/i,
      "worker strip must wrap or reflow instead of forcing one wide row"
    );
    assert.doesNotMatch(
      workerCss,
      /white-space\s*:\s*nowrap/i,
      "worker strip labels must be allowed to wrap on phone width"
    );

    const fixedWide = [
      ...workerCss.matchAll(/(?:^|[;\s])(?:min-)?width\s*:\s*(\d+)px/gi),
    ]
      .map((match) => Number(match[1]))
      .filter((px) => px >= 360);
    assert.deepEqual(
      fixedWide,
      [],
      `worker strip must not set fixed widths at or above phone width (${fixedWide.join(", ")}px)`
    );
    assert.match(
      workerCss,
      /(overflow-wrap\s*:\s*(?:anywhere|break-word)|word-break\s*:\s*break-word|min-width\s*:\s*0|max-width\s*:\s*100%)/i,
      "worker strip text must wrap or truncate long names/ids safely"
    );

    const phoneRules = maxWidthMediaBlocks(css).filter(
      (block) => block.maxWidth <= 720 && /\.worker-(?:strip|chip|name|login|dot|health)/i.test(block.body)
    );
    assert.ok(
      phoneRules.length > 0,
      "a phone-width media query must adjust the worker health strip"
    );
  }
);
