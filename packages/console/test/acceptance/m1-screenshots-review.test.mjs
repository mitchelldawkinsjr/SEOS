/**
 * M1 acceptance tests for AC-001:
 * "screenshots and the two-page review run from one command; full suite green
 * (gate runs `npm test`)".
 *
 * Verification-first: every test is skipped until WS1/WS2/E implement the
 * fixture-backed screenshot + review command and wire the console suite into
 * the root npm test gate. Feature streams enable these tests as they land.
 *
 * The public entry point is the existing console command `npm run review:ui`
 * (from packages/console). It must serve the console against fixture data,
 * capture every route at desktop (1440px) and phone (390px) widths, and write
 * the Runtime + epic workspace review (findings with page/size/severity and
 * axe-core violations by rule) from that same command — with no live control
 * plane running.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  CONSOLE_ROUTES,
  REPO_ROOT,
  REVIEW_PAGES,
  SEVERITIES,
  VIEWPORTS,
  assertOneCommandWired,
  formatCommandFailure,
  readConsoleManifest,
  reportSignature,
  runReviewCommandOnce,
} from "../fixtures/m1-review.mjs";

const EXPECTED_REVIEW_COVERAGE = REVIEW_PAGES.flatMap((page) =>
  VIEWPORTS.map((viewport) => ({ page, size: viewport.name })),
);
const EXPECTED_AXE_RULE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

let firstRunPromise;
function firstRun() {
  firstRunPromise ??= runReviewCommandOnce();
  return firstRunPromise;
}

function assertCleanRun(run) {
  assert.equal(
    run.result.code,
    0,
    formatCommandFailure({ ...run.result, controlPlaneHits: run.controlPlaneHits }),
  );
  assert.deepEqual(
    run.controlPlaneHits,
    [],
    "the command must serve fixture data itself and never contact a live control plane",
  );
}

function wildcardToRegExp(pattern) {
  const text = String(pattern);
  let out = "^";
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "*") {
      if (text[index + 1] === "*") {
        if (text[index + 2] === "/") {
          out += "(?:.*/)?";
          index += 2;
        } else {
          out += ".*";
          index += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if ("\\^$+?.()|[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`${out}$`);
}

function testScriptCovers(script, relativeFile) {
  const tokens = String(script || "").match(/\S+/g) || [];
  return tokens.some(
    (token) =>
      (token.includes("*") || token === relativeFile) &&
      wildcardToRegExp(token).test(relativeFile),
  );
}

test.skip(
  "AC-001: one command captures every console route at desktop and phone sizes without a live control plane",
  async () => {
    assertOneCommandWired();
    const run = await firstRun();
    assertCleanRun(run);

    assert.deepEqual(
      run.screenshots.issues,
      [],
      `the one command must capture every route at both sizes:\n${run.screenshots.issues.join("\n")}`,
    );

    const covered = new Set(
      run.screenshots.entries.map(
        (entry) => `${entry.route}:${entry.viewport}`,
      ),
    );
    for (const route of CONSOLE_ROUTES) {
      for (const viewport of VIEWPORTS) {
        assert.ok(
          covered.has(`${route.name}:${viewport.name}`),
          `missing ${viewport.name} screenshot for ${route.name} (${route.path})`,
        );
      }
    }
  },
);

test.skip(
  "AC-001: the same one command records the Runtime and epic workspace review findings with page, size and severity",
  async () => {
    assertOneCommandWired();
    const run = await firstRun();
    assertCleanRun(run);

    const review = run.review;
    assert.ok(
      review.sources.length > 0,
      "no machine-readable review report found under packages/console/review/out (expected JSON with findings, reviewed coverage and axe results)",
    );
    assert.ok(
      review.hasFindingsField,
      "the review report must include a findings array",
    );

    const reviewed = new Set(
      review.reviewed.map((entry) => `${entry.page}:${entry.size}`),
    );
    for (const { page, size } of EXPECTED_REVIEW_COVERAGE) {
      assert.ok(
        reviewed.has(`${page}:${size}`),
        `the review report must record that ${page} was reviewed at ${size} size`,
      );
    }

    for (const finding of review.findings) {
      assert.ok(
        REVIEW_PAGES.includes(finding.page),
        `finding page must be one of ${REVIEW_PAGES.join(", ")}, got ${JSON.stringify(finding.page)} in ${JSON.stringify(finding.raw)}`,
      );
      assert.ok(
        VIEWPORTS.some((viewport) => viewport.name === finding.size),
        `finding size must be desktop or phone, got ${JSON.stringify(finding.size)} in ${JSON.stringify(finding.raw)}`,
      );
      assert.ok(
        SEVERITIES.includes(finding.severity),
        `finding severity must be one of ${SEVERITIES.join("/")}, got ${JSON.stringify(finding.severity)} in ${JSON.stringify(finding.raw)}`,
      );
      assert.ok(
        finding.detail.length > 0,
        `finding must say what a reader sees: ${JSON.stringify(finding.raw)}`,
      );
    }
  },
);

test.skip(
  "AC-001: the two-page review lists axe-core accessibility violations by axe rule",
  async () => {
    assertOneCommandWired();
    const run = await firstRun();
    assertCleanRun(run);

    const review = run.review;
    assert.ok(
      review.sources.length > 0,
      "no machine-readable review report found under packages/console/review/out",
    );

    for (const { page, size } of EXPECTED_REVIEW_COVERAGE) {
      const axeRun = review.axeRuns.find(
        (entry) => entry.page === page && entry.size === size,
      );
      assert.ok(
        axeRun,
        `the review report must include an axe-core run (violations array, possibly empty) for ${page} at ${size}`,
      );
      assert.ok(
        Array.isArray(axeRun.violations),
        `axe results for ${page} at ${size} must list violations`,
      );
      for (const violation of axeRun.violations) {
        assert.ok(
          typeof violation.rule === "string" &&
            violation.rule.length > 0 &&
            EXPECTED_AXE_RULE.test(violation.rule),
          `each accessibility violation must be listed by its axe rule id, got ${JSON.stringify(violation.raw)}`,
        );
        assert.ok(
          REVIEW_PAGES.includes(violation.page),
          `axe violation page must be runtime or epic-workspace, got ${JSON.stringify(violation.page)}`,
        );
        assert.ok(
          VIEWPORTS.some((viewport) => viewport.name === violation.size),
          `axe violation size must be desktop or phone, got ${JSON.stringify(violation.size)}`,
        );
      }
    }

    for (const violation of review.axeViolations) {
      assert.ok(
        typeof violation.rule === "string" &&
          violation.rule.length > 0 &&
          EXPECTED_AXE_RULE.test(violation.rule),
        `each accessibility violation must be listed by its axe rule id, got ${JSON.stringify(violation.raw)}`,
      );
    }
  },
);

test.skip(
  "AC-001: re-running the one command reproduces the same review findings and axe rule list",
  async () => {
    assertOneCommandWired();
    const first = await firstRun();
    assertCleanRun(first);
    assert.ok(
      first.review.sources.length > 0,
      "no machine-readable review report found on the first run",
    );

    const second = await runReviewCommandOnce();
    assertCleanRun(second);
    assert.deepEqual(
      second.screenshots.issues,
      [],
      `the repeat run must still capture every route:\n${second.screenshots.issues.join("\n")}`,
    );
    assert.ok(
      second.review.sources.length > 0,
      "no machine-readable review report found on the repeat run",
    );
    assert.equal(
      reportSignature(second.review),
      reportSignature(first.review),
      "reproducible review: two runs from a clean review/out must produce the same findings and axe rule list",
    );
  },
);

test.skip(
  "AC-001: npm test at the repository root discovers and runs the console acceptance suite",
  () => {
    const rootManifest = JSON.parse(
      readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
    );
    const consoleManifest = readConsoleManifest();
    const rootTest = String(rootManifest.scripts?.test || "");
    const consoleTest = String(consoleManifest.scripts?.test || "");

    const rootRunsConsole =
      /packages\/console\/test\/\S*\.test\.mjs/.test(rootTest) ||
      /(?:--workspace(?:=|\s+)|-w\s*)@seos\/console\b/.test(rootTest) ||
      /@seos\/console\b/.test(rootTest) ||
      /(?:--workspaces\b|-ws\b)/.test(rootTest);
    assert.ok(
      rootRunsConsole,
      `root "npm test" must run the packages/console suite (the AC-001 gate command); got: ${rootTest}`,
    );

    assert.match(consoleTest, /node\s+--test/, "packages/console test must run node --test");
    assert.ok(
      testScriptCovers(
        consoleTest,
        "test/acceptance/m1-screenshots-review.test.mjs",
      ),
      `packages/console "npm test" must discover test/acceptance/m1-screenshots-review.test.mjs; got: ${consoleTest}`,
    );
  },
);
