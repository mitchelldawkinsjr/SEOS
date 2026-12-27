/**
 * End-to-end WS2 AC-001 slice tests: Runtime + epic workspace reviewed at
 * desktop and phone against fixture data (no live control plane), with real
 * axe-core rules and byte-for-byte reproducible findings.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import {
  CONSOLE_DIR,
  REVIEW_PAGES,
  SEVERITIES,
  VIEWPORTS,
  assertAxeCoverage,
  loadReviewArtifacts,
  readPngSize,
  reportSignature,
  startControlPlaneSentinel,
} from "../fixtures/m1-review.mjs";
import { runTwoPageReview } from "../../src/ws2-review/review.mjs";
import { installFixtureRoutes } from "../../src/ws2-review/fixture.mjs";
import { startConsoleServer } from "../../src/ws2-review/server.mjs";
import { evaluateSnapshot } from "../../src/ws2-review/checks.mjs";

const EXPECTED_REVIEW = REVIEW_PAGES.flatMap((page) =>
  VIEWPORTS.map((viewport) => `${page}:${viewport.name}`),
).sort();

const RULE_IDS = new Set(["link-in-text-block", "nested-interactive"]);

const STALE_ENV_KEYS = [
  "VITE_API_URL",
  "VITE_API_TOKEN",
  "SEOS_API_URL",
  "SEOS_CONTROL_PLANE_URL",
  "CONTROL_PLANE_URL",
  "CONTROL_PLANE_TOKEN",
  "API_TOKEN",
];

function runNode(args, { cwd, env, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      finish({ code: null, signal: "SIGKILL", stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      finish({ code, signal, stdout, stderr, timedOut: false });
    });
  });
}

function assertFinding(report, page, size, severity, check) {
  const match = report.findings.find(
    (finding) =>
      finding.page === page &&
      finding.size === size &&
      finding.severity === severity &&
      finding.check === check,
  );
  assert.ok(
    match,
    `expected ${page}/${size} ${severity} ${check}; got:\n${report.findings
      .filter((finding) => finding.page === page && finding.size === size)
      .map((finding) => `${finding.severity} ${finding.check}`)
      .join("\n")}`,
  );
  return match;
}

test("WS2 review covers Runtime and epic workspace at both sizes with reproducible findings and axe rules", async (t) => {
  const sentinel = await startControlPlaneSentinel();
  t.after(() => sentinel.close());

  const savedEnv = new Map(STALE_ENV_KEYS.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  // Point every usual live-control-plane knob at the sentinel. The review must
  // stay on its intercepted fixture data and never hit these URLs.
  process.env.VITE_API_URL = sentinel.url;
  process.env.VITE_API_TOKEN = "stale-sentinel-token";
  process.env.SEOS_API_URL = sentinel.url;
  process.env.SEOS_CONTROL_PLANE_URL = sentinel.url;
  process.env.CONTROL_PLANE_URL = sentinel.url;
  process.env.CONTROL_PLANE_TOKEN = "stale-sentinel-token";

  const server = await startConsoleServer();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const dir = mkdtempSync(join(tmpdir(), "ws2-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportPath = join(dir, "ws2-review.json");
  const markdownPath = join(dir, "ws2-review.md");
  const screenshotDir = join(dir, "screenshots");

  const report = await runTwoPageReview({
    browser,
    baseUrl: server.url,
    reportPath,
    markdownPath,
    screenshotDir,
    async installRoutes(context, options) {
      await installFixtureRoutes(context, options);
      await context.route("**/remote-launches/*/events*", async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 800));
        await route.fallback();
      });
    },
  });

  assert.deepEqual(sentinel.hits, [], "review must not contact a live control plane");
  assert.deepEqual(
    report.reviewed.map((entry) => `${entry.page}:${entry.size}`).sort(),
    EXPECTED_REVIEW,
  );
  for (const finding of report.findings) {
    assert.ok(REVIEW_PAGES.includes(finding.page), `bad finding page ${finding.page}`);
    assert.ok(
      VIEWPORTS.some((viewport) => viewport.name === finding.size),
      `bad finding size ${finding.size}`,
    );
    assert.ok(SEVERITIES.includes(finding.severity), `bad severity ${finding.severity}`);
    assert.ok(finding.detail.length > 0, "finding detail must not be empty");
  }

  // Findings are grounded in the actual fixture pages, not invented rows.
  assertFinding(report, "runtime", "desktop", "should", "design-casing");
  assertFinding(report, "runtime", "desktop", "should", "design-amber-reserved");
  assertFinding(report, "runtime", "desktop", "should", "data-raw-clock-time");
  assertFinding(report, "runtime", "desktop", "should", "words-internal-id-label");
  assertFinding(report, "runtime", "desktop", "should", "controls-duplicate-button-name");
  assertFinding(report, "runtime", "phone", "blocker", "layout-horizontal-overflow");
  assertFinding(report, "epic-workspace", "desktop", "should", "controls-primary-action-count");
  assertFinding(report, "epic-workspace", "desktop", "should", "design-amber-reserved");
  assertFinding(report, "epic-workspace", "desktop", "should", "controls-duplicate-button-name");
  assertFinding(report, "epic-workspace", "desktop", "nice", "layout-numeric-alignment");
  assertFinding(report, "epic-workspace", "phone", "blocker", "layout-horizontal-overflow");
  assert.ok(
    !report.findings.some(
      (finding) =>
        finding.page === "runtime" &&
        finding.size === "desktop" &&
        finding.check === "layout-horizontal-overflow",
    ),
    "desktop Runtime must not be flagged for horizontal overflow",
  );

  const runtimeOverflow = assertFinding(
    report,
    "runtime",
    "phone",
    "blocker",
    "layout-horizontal-overflow",
  );
  assert.match(runtimeOverflow.detail, /Remote launch queue/);
  const epicOverflow = assertFinding(
    report,
    "epic-workspace",
    "phone",
    "blocker",
    "layout-horizontal-overflow",
  );
  assert.match(epicOverflow.detail, /Plan digest/);
  assert.match(epicOverflow.detail, /Workstreams/);

  // axe-core results are exposed both as runs (by rule) and as findings with rule ids.
  assert.deepEqual(
    report.axe.map((run) => `${run.page}:${run.size}`).sort(),
    EXPECTED_REVIEW,
  );
  for (const run of report.axe) {
    assert.equal(run.engine, "axe-core");
    assert.equal(run.version, "4.11.4");
    assert.ok(Array.isArray(run.violations));
    for (const violation of run.violations) {
      assert.ok(RULE_IDS.has(violation.rule), `unexpected axe rule ${violation.rule}`);
    }
  }
  const ruleSet = (page, size) =>
    report.axe
      .find((run) => run.page === page && run.size === size)
      .violations.map((violation) => violation.rule)
      .sort();
  assert.deepEqual(ruleSet("runtime", "desktop"), []);
  assert.deepEqual(ruleSet("runtime", "phone"), []);
  assert.deepEqual(ruleSet("epic-workspace", "desktop"), [
    "link-in-text-block",
    "nested-interactive",
  ]);
  assert.deepEqual(ruleSet("epic-workspace", "phone"), [
    "link-in-text-block",
    "nested-interactive",
  ]);
  for (const violation of report.axe.flatMap((run) => run.violations)) {
    assert.match(violation.rule, /^[A-Za-z0-9][A-Za-z0-9-]*$/);
  }
  const axeFindings = report.findings.filter((finding) => finding.category === "accessibility");
  assert.equal(
    axeFindings.filter((finding) => finding.page === "epic-workspace").length,
    4,
    "two axe rules at two sizes should produce four accessibility findings",
  );
  assert.ok(axeFindings.every((finding) => typeof finding.rule === "string" && finding.rule));

  // Screenshot evidence exists at both viewport widths.
  for (const viewport of VIEWPORTS) {
    for (const page of REVIEW_PAGES) {
      const png = readPngSize(join(screenshotDir, viewport.name, `${page}.png`));
      assert.ok(png, `missing screenshot for ${page}@${viewport.name}`);
      assert.equal(png.width, viewport.width);
      assert.ok(png.height > 0);
    }
  }

  // Acceptance harness normalizer sees all reviewed pairs, findings and axe runs.
  const artifacts = loadReviewArtifacts({ root: dir });
  assert.deepEqual(artifacts.sources, ["ws2-review.json"]);
  assert.ok(artifacts.hasFindingsField);
  assert.deepEqual(
    artifacts.reviewed.map((entry) => `${entry.page}:${entry.size}`).sort(),
    EXPECTED_REVIEW,
  );
  assert.equal(artifacts.axeRuns.length, 4);
  assertAxeCoverage(artifacts);
  assert.deepEqual(
    artifacts.axeRuns
      .find((run) => run.page === "epic-workspace" && run.size === "desktop")
      .violations.map((violation) => violation.rule)
      .sort(),
    ["link-in-text-block", "nested-interactive"],
  );
  for (const violation of artifacts.axeViolations) {
    assert.match(violation.rule, /^[A-Za-z0-9][A-Za-z0-9-]*$/);
  }

  const markdown = readFileSync(markdownPath, "utf8");
  assert.match(markdown, /link-in-text-block/);
  assert.match(markdown, /nested-interactive/);
  assert.match(markdown, /Not automated/);

  // A second run into a different clean directory reproduces the exact same report.
  const firstJson = readFileSync(reportPath, "utf8");
  const firstSignature = reportSignature(loadReviewArtifacts({ root: dir }));
  const secondDir = mkdtempSync(join(tmpdir(), "ws2-review-second-"));
  t.after(() => rmSync(secondDir, { recursive: true, force: true }));
  const secondReportPath = join(secondDir, "ws2-review.json");
  await runTwoPageReview({
    browser,
    baseUrl: server.url,
    reportPath: secondReportPath,
    markdownPath: join(secondDir, "ws2-review.md"),
    screenshotDir: join(secondDir, "screenshots"),
  });
  const secondJson = readFileSync(secondReportPath, "utf8");
  assert.equal(secondJson, firstJson, "review report must be reproducible byte-for-byte");
  assert.equal(
    reportSignature(loadReviewArtifacts({ root: secondDir })),
    firstSignature,
    "review signature must be reproducible",
  );
  assert.deepEqual(sentinel.hits, [], "repeat review must not contact a live control plane");
});

test("WS2 CLI runs standalone without contacting live control-plane environment URLs", async (t) => {
  const sentinel = await startControlPlaneSentinel();
  t.after(() => sentinel.close());
  const dir = mkdtempSync(join(tmpdir(), "ws2-review-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const env = {
    ...process.env,
    VITE_API_URL: sentinel.url,
    VITE_API_TOKEN: "stale-sentinel-token",
    SEOS_API_URL: sentinel.url,
    CONTROL_PLANE_URL: sentinel.url,
    CONTROL_PLANE_TOKEN: "stale-sentinel-token",
    CI: "1",
    NO_COLOR: "1",
  };
  const reportPath = join(dir, "ws2-review.json");
  const markdownPath = join(dir, "ws2-review.md");
  const screenshotDir = join(dir, "screenshots");
  const result = await runNode(
    [
      join(CONSOLE_DIR, "src/ws2-review/cli.mjs"),
      "--report",
      reportPath,
      "--markdown",
      markdownPath,
      "--screenshots",
      screenshotDir,
    ],
    { cwd: CONSOLE_DIR, env, timeoutMs: 120_000 },
  );
  assert.equal(
    result.code,
    0,
    `CLI exited code=${result.code} signal=${result.signal}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  assert.match(result.stdout, /WS2 review: \d+ finding\(s\)/);
  assert.deepEqual(sentinel.hits, [], "CLI must not contact a live control plane");

  const artifacts = loadReviewArtifacts({ root: dir });
  assert.deepEqual(
    artifacts.reviewed.map((entry) => `${entry.page}:${entry.size}`).sort(),
    EXPECTED_REVIEW,
  );
  assert.ok(artifacts.hasFindingsField);
  assert.ok(artifacts.findings.length > 0);
  assertAxeCoverage(artifacts);
  assert.ok(readFileSync(markdownPath, "utf8").includes("axe-core violations by rule"));
  for (const viewport of VIEWPORTS) {
    for (const page of REVIEW_PAGES) {
      assert.ok(readPngSize(join(screenshotDir, viewport.name, `${page}.png`)));
    }
  }
});

test("WS2 checklist is pure and does not mutate its snapshot", () => {
  const input = {
    layout: {
      viewportWidth: 390,
      scrollWidth: 657,
      horizontalOverflow: 267,
      overflowingPanels: ["Remote launch queue"],
    },
    text: { rawPlaceholders: [], rawIsoTimestamps: [], rawClockTimes: [] },
    controls: { buttons: [], actionLabels: [], tableHeaders: [], primaryButtons: [] },
    design: { amberPills: [] },
    tables: [],
  };
  const copy = JSON.stringify(input);
  const findings = evaluateSnapshot({ page: "runtime", size: "phone", snapshot: input });
  assert.equal(JSON.stringify(input), copy);
  assert.equal(findings.length, 1);
});
