/**
 * WS1 acceptance: one command serves the console against fixture data and
 * captures every console route at desktop (1440px) and phone (390px) widths
 * without a live control plane.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildConsoleFixture, CONSOLE_ROUTES, VIEWPORTS } from "../fixtures/m1-console-fixture.mjs";
import {
  loadReviewArtifacts,
  startControlPlaneSentinel,
} from "../fixtures/m1-review.mjs";
import { captureConsolePages } from "../../src/ws1-page/capture.mjs";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "ws1-capture-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("WS1: fixture routes cover every page declared in App.tsx", () => {
  const app = readFileSync(join(PACKAGE_ROOT, "src/App.tsx"), "utf8");
  const pages = [...app.matchAll(/<Route (index|path="([^"]+)") element=\{<(\w+Page)\b/g)]
    .map(([, , path]) => path ? `/${path}` : "/");
  const captured = CONSOLE_ROUTES.map(({ path }) => path.replace(/\/epics\/[^/]+$/, "/epics/:id"));
  assert.deepEqual(captured.sort(), pages.sort());
});

function readPngSize(file) {
  const bytes = readFileSync(file);
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", `${file} is not a PNG`);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function assertAllCaptures(outDir, screenshots) {
  assert.equal(
    screenshots.length,
    CONSOLE_ROUTES.length * VIEWPORTS.length,
    "expected one screenshot per route at both viewport sizes",
  );
  for (const viewport of VIEWPORTS) {
    for (const route of CONSOLE_ROUTES) {
      const file = join(outDir, viewport.name, `${route.name}.png`);
      assert.ok(existsSync(file), `missing ${viewport.name} screenshot for ${route.name}`);
      const size = readPngSize(file);
      assert.equal(
        size.width,
        viewport.width,
        `${viewport.name}/${route.name}.png must be ${viewport.width}px wide`,
      );
      assert.ok(size.height > 0, `${viewport.name}/${route.name}.png has no height`);
      const record = screenshots.find(
        (shot) => shot.route === route.name && shot.viewport === viewport.name,
      );
      assert.ok(record, `missing manifest record for ${route.name}:${viewport.name}`);
      assert.equal(record.file, `${viewport.name}/${route.name}.png`);
      assert.equal(record.pixelWidth, viewport.width);
      assert.equal(record.pixelHeight, size.height);
    }
  }
}

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["src/ws1-page/cli.mjs", ...args], {
      cwd: PACKAGE_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => resolve({ code: null, error, stdout, stderr }));
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function fixtureEnvironment(sentinelUrl) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(VITE_API_URL|VITE_API_TOKEN|SEOS_API_URL|SEOS_CONTROL_PLANE_URL|CONTROL_PLANE_URL|CONTROL_PLANE_TOKEN|API_TOKEN|PLAYWRIGHT_BASE_URL|PLAYWRIGHT_SKIP_WEBSERVER)$/i.test(
        key,
      )
    ) {
      delete env[key];
    }
  }
  // Point every usual live-control-plane knob at a sentinel that records hits.
  env.VITE_API_URL = sentinelUrl;
  env.VITE_API_TOKEN = "m1-fixture-token";
  env.SEOS_API_URL = sentinelUrl;
  env.SEOS_CONTROL_PLANE_URL = sentinelUrl;
  env.CONTROL_PLANE_URL = sentinelUrl;
  env.CONTROL_PLANE_TOKEN = "m1-fixture-token";
  env.CI = "1";
  env.NO_COLOR = "1";
  return env;
}

test("WS1: captureConsolePages captures every route at desktop and phone sizes against fixtures", async (t) => {
  const outDir = tempDir(t);
  const result = await captureConsolePages({ outDir });

  assertAllCaptures(outDir, result.screenshots);

  assert.ok(result.fixtureRequests.length > 0, "no fixture requests were served");
  for (const request of result.fixtureRequests) {
    assert.equal(request.method, "GET", `capture sent a non-GET request: ${request.path}`);
    assert.ok(
      request.path.startsWith("/v1/"),
      `capture requested outside the fixture API: ${request.path}`,
    );
  }
  const requestedPaths = new Set(result.fixtureRequests.map((request) => request.path.split("?")[0]));
  for (const path of ["/v1/capabilities", "/v1/epics/epic-m1", "/v1/workstreams"]) {
    assert.ok(requestedPaths.has(path), `fixture data was not used for ${path}`);
  }

  const manifest = JSON.parse(readFileSync(join(outDir, "screenshots.json"), "utf8"));
  assert.equal(manifest.fixture.liveControlPlane, false);
  assert.equal(manifest.screenshots.length, result.screenshots.length);
  assert.equal(manifest.screenshots.find((s) => s.route === "epic-workspace" && s.viewport === "desktop").path, "/epics/epic-m1");

  // The screenshot manifest must not look like the WS2 review report.
  assert.deepEqual(loadReviewArtifacts({ root: outDir }).sources, []);
});

test("WS1: rejected fixture credentials cannot produce a sign-in screenshot", async (t) => {
  const outDir = tempDir(t);
  const fixture = buildConsoleFixture();
  fixture.resolveFixtureRequest = () => ({ status: 401, body: { message: "Unauthorized" } });
  await assert.rejects(
    captureConsolePages({ outDir, fixture, routes: [CONSOLE_ROUTES[0]], viewports: [VIEWPORTS[0]] }),
    /Fixture failed for \//,
  );
  assert.equal(existsSync(join(outDir, "desktop/home.png")), false);
  assert.equal(existsSync(join(outDir, "screenshots.json")), false);
});

test("WS1: one CLI command captures all screenshots without touching a live control plane", async (t) => {
  const outDir = tempDir(t);
  const sentinel = await startControlPlaneSentinel();
  t.after(() => sentinel.close());
  const env = fixtureEnvironment(sentinel.url);

  const run = await runCli(["--out", outDir], env);
  assert.equal(
    run.code,
    0,
    `CLI exited code=${run.code}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`,
  );
  assert.deepEqual(sentinel.hits, [], "capture must not contact a live control plane");

  const manifest = JSON.parse(readFileSync(join(outDir, "screenshots.json"), "utf8"));
  assertAllCaptures(outDir, manifest.screenshots);
  assert.match(run.stdout, /Captured 20 fixture screenshots/);
});
