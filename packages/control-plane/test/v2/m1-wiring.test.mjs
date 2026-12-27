import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const read = (relative) => readFileSync(join(ROOT, relative), "utf8");
const readJson = (relative) => JSON.parse(read(relative));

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

function scriptCovers(script, relativeFile) {
  const tokens = String(script || "").match(/\S+/g) || [];
  return tokens.some(
    (token) =>
      (token.includes("*") || token === relativeFile) &&
      wildcardToRegExp(token).test(relativeFile),
  );
}

const WIRING_DOC = "docs/M1-WIRING.md";

const REQUIRED_PATHS = [
  "packages/console/src/ws1-page/index.mjs",
  "packages/console/src/ws1-page/capture.mjs",
  "packages/console/src/ws1-page/panel-checks.mjs",
  "packages/console/src/ws1-page/cli.mjs",
  "packages/console/src/ws1-page/README.md",
  "packages/console/test/ws1-page/capture-console.test.mjs",
  "packages/console/scripts/review-ui.mjs",
  "packages/console/src/ws2-review/index.mjs",
  "packages/console/src/ws2-review/review.mjs",
  "packages/console/src/ws2-review/checks.mjs",
  "packages/console/src/ws2-review/constants.mjs",
  "packages/console/src/ws2-review/axe.mjs",
  "packages/console/src/ws2-review/snapshot.mjs",
  "packages/console/src/ws2-review/report.mjs",
  "packages/console/src/ws2-review/fixture.mjs",
  "packages/console/src/ws2-review/server.mjs",
  "packages/console/src/ws2-review/cli.mjs",
  "packages/console/src/ws2-review/README.md",
  "packages/console/src/ws2-review/vendor/axe.min.js",
  "packages/console/review/CHECKLIST.md",
  "packages/console/test/ws2-review/checks.test.mjs",
  "packages/console/test/ws2-review/readiness.test.mjs",
  "packages/console/test/ws2-review/review.integration.test.mjs",
  "packages/console/test/acceptance/m1-harness.test.mjs",
  "packages/console/test/fixtures/m1-console-fixture.mjs",
  "packages/console/test/fixtures/m1-review.mjs",
  "README.md",
  "docs/README.md",
  "packages/control-plane/README.md",
  "packages/console/src/ws1-rename/index.js",
  "packages/console/src/ws1-rename/index.d.ts",
  "packages/console/src/ws1-rename/WIRING.md",
  "packages/console/src/pages/Epics.tsx",
  "packages/console/test/ws1-rename/rename.test.mjs",
  "packages/console/src/components/Shell.tsx",
  "packages/console/src/App.tsx",
  "packages/console/src/api/client.ts",
  "packages/console/test/m1/ac-001-console.test.mjs",
  "packages/console/test/m1/ac-001-api.test.mjs",
  "packages/console/test/m1/ac-001-epic-rows.test.mjs",
  "packages/console/src/ws2-one/index.ts",
  "packages/console/src/ws2-one/EpicRows.tsx",
  "packages/console/src/ws2-one/epic-rows.js",
  "packages/console/src/ws2-one/epic-rows.d.ts",
  "packages/console/src/ws2-one/one-row.css",
  "packages/console/src/ws2-one/INTEGRATION.md",
  "packages/console/test/ws2-one/epic-rows.test.mjs",
  "packages/console/test/ws2-one/epic-rows-api.test.mjs",
  "packages/console/test/ws2-one/epic-rows-ssr.test.mjs",
  "packages/console/test/ws2-one/epic-rows-browser.test.mjs",
  "packages/console/test/ws2-one/harness.tsx",
  "packages/console/README.md",
  "packages/console/e2e/panels.review.spec.mjs",
  "packages/console/test/acceptance/m1-screenshots-review.test.mjs",
  "packages/control-plane/src/ws1-server/index.mjs",
  "packages/control-plane/src/ws1-server/feed.mjs",
  "packages/control-plane/src/ws1-server/scope.mjs",
  "packages/control-plane/src/ws1-server/store.mjs",
  "packages/control-plane/src/ws1-server/WIRING.md",
  "packages/control-plane/src/ws2-scope/index.mjs",
  "packages/control-plane/src/ws2-scope/store.mjs",
  "packages/control-plane/src/ws2-scope/WIRING.md",
  "packages/control-plane/src/v2/routes.mjs",
  "packages/control-plane/src/server.mjs",
  "packages/console/src/pages/NeedsYou.tsx",
  "packages/console/src/components/ScopeEditor.tsx",
  "packages/control-plane/test/ws1-server/installed-store.test.mjs",
  "packages/control-plane/test/ws1-server/waiting-http.test.mjs",
  "packages/control-plane/test/ws1-server/waiting-feed-acceptance.test.mjs",
  "packages/control-plane/test/ws2-scope/scope-card-store.test.mjs",
  "packages/control-plane/test/ws2-scope/scope-card-acceptance.test.mjs",
  "packages/control-plane/test/ws2-scope/fixtures.mjs",
  "packages/control-plane/test/v2/m1-waiting-feed-acceptance.test.mjs",
  "packages/control-plane/src/ws1-pause/index.mjs",
  "packages/control-plane/src/ws1-pause/store.mjs",
  "packages/control-plane/src/ws1-pause/worker.mjs",
  "packages/control-plane/src/ws1-pause/WIRING.md",
  "packages/mac-worker/src/worker.mjs",
  "packages/mac-worker/src/run-v2-launch.mjs",
  "packages/control-plane/migrations/001_v2_init.sql",
  "packages/control-plane/migrations/003_remote_launches.sql",
  "packages/control-plane/migrations/005_remote_launch_heartbeat.sql",
  "packages/control-plane/test/ws1-pause/pause-store.test.mjs",
  "packages/control-plane/test/ws1-pause/pause-e2e.test.mjs",
  "packages/control-plane/test/ws1-pause/stop-launch.test.mjs",
  "packages/control-plane/test/v2/m1-acceptance.test.mjs",
  "packages/console/src/ws2-restore/RestoreButton.tsx",
  "packages/console/src/ws2-restore/restore-controller.js",
  "packages/console/src/ws2-restore/restore-controller.d.ts",
  "packages/console/src/ws2-restore/INTEGRATION.md",
  "packages/console/src/pages/EpicWorkspace.tsx",
  "packages/console/test/ws2-restore/restore-controller.test.mjs",
  "packages/console/test/ws2-restore/restore-button.test.mjs",
  "packages/console/test/acceptance/m1.test.mjs",
  "package.json",
  "packages/control-plane/package.json",
  "packages/console/package.json",
  "packages/mac-worker/package.json",
  "docker-compose.v2.yml",
  ".github/workflows/ci.yml",
];

test("M1 wiring record lists every stream and every relative link resolves", () => {
  const doc = read(WIRING_DOC);
  const links = [...doc.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]);
  assert.ok(links.length > 0, "wiring record has no markdown links");
  for (const link of links) {
    if (/^(?:https?:|mailto:|#)/.test(link)) continue;
    const target = link.split("#")[0];
    const resolved = resolve(ROOT, "docs", target);
    assert.ok(existsSync(resolved), `broken link in ${WIRING_DOC}: ${link}`);
  }
  for (const path of REQUIRED_PATHS) {
    assert.ok(doc.includes(path), `wiring record is missing ${path}`);
  }
  assert.match(doc, /WS1 — Page screenshots/);
  assert.match(doc, /WS2 — Review of Runtime and the epic workspace/);
  assert.match(doc, /WS1 — Rename Portfolio to Epics/);
  assert.match(doc, /WS2 — One row per epic/);
  assert.match(doc, /WS2 — Runtime and epic workspace review/);
  assert.match(doc, /WS1 — Waiting feed/);
  assert.match(doc, /WS2 — Scope-gap card/);
  assert.match(doc, /WS1 — Pause/);
  assert.match(doc, /WS2 — Restore/);
  assert.match(doc, /Surfaces that do not apply/);
});

test("shared indexes link the M1 wiring docs and those links resolve", () => {
  const indexLinks = [
    { file: "README.md", target: "docs/M1-WIRING.md" },
    { file: "docs/README.md", target: "M1-WIRING.md" },
    { file: "packages/control-plane/README.md", target: "../console/src/ws1-rename/WIRING.md" },
    { file: "packages/control-plane/README.md", target: "../console/src/ws2-one/INTEGRATION.md" },
    { file: "packages/control-plane/README.md", target: "../console/src/ws1-page/README.md" },
    { file: "packages/control-plane/README.md", target: "../console/src/ws2-review/README.md" },
    { file: "packages/control-plane/README.md", target: "src/ws1-server/WIRING.md" },
    { file: "packages/control-plane/README.md", target: "src/ws2-scope/WIRING.md" },
    { file: "packages/control-plane/README.md", target: "src/ws1-pause/WIRING.md" },
    { file: "packages/control-plane/README.md", target: "../../docs/M1-WIRING.md" },
    { file: "packages/control-plane/README.md", target: "../console/src/ws2-restore/INTEGRATION.md" },
    { file: "packages/mac-worker/README.md", target: "../control-plane/src/ws1-pause/WIRING.md" },
    { file: "packages/mac-worker/README.md", target: "../../docs/M1-WIRING.md" },
    { file: "packages/console/src/ws2-restore/INTEGRATION.md", target: "../../../../docs/M1-WIRING.md" },
    { file: "README.md", target: "packages/console/README.md" },
    { file: "packages/console/README.md", target: "../../docs/M1-WIRING.md" },
    { file: "packages/console/README.md", target: "src/ws1-page/README.md" },
    { file: "packages/console/README.md", target: "src/ws2-review/README.md" },
    { file: "packages/console/README.md", target: "src/ws1-rename/WIRING.md" },
    { file: "packages/console/README.md", target: "src/ws2-one/INTEGRATION.md" },
    { file: "packages/console/README.md", target: "src/ws2-restore/INTEGRATION.md" },
    { file: "packages/console/README.md", target: "review/CHECKLIST.md" },
  ];
  for (const { file, target } of indexLinks) {
    const content = read(file);
    assert.ok(content.includes(`](${target})`), `${file} does not link ${target}`);
    const resolved = resolve(ROOT, dirname(file), target.split("#")[0]);
    assert.ok(existsSync(resolved), `link in ${file} does not resolve: ${target}`);
  }
});

test("M1 suites run through the existing root, package, and CI entry points", () => {
  const rootScripts = readJson("package.json").scripts;
  const controlPlaneScripts = readJson("packages/control-plane/package.json").scripts;
  const consoleScripts = readJson("packages/console/package.json").scripts;
  const macWorkerScripts = readJson("packages/mac-worker/package.json").scripts;

  for (const ws1Test of [
    "packages/control-plane/test/ws1-pause/pause-store.test.mjs",
    "packages/control-plane/test/ws1-pause/pause-e2e.test.mjs",
    "packages/control-plane/test/ws1-pause/stop-launch.test.mjs",
    "packages/control-plane/test/ws1-server/installed-store.test.mjs",
    "packages/control-plane/test/ws1-server/waiting-http.test.mjs",
    "packages/control-plane/test/ws1-server/waiting-feed-acceptance.test.mjs",
    "packages/control-plane/test/ws2-scope/scope-card-store.test.mjs",
    "packages/control-plane/test/ws2-scope/scope-card-acceptance.test.mjs",
  ]) {
    assert.ok(scriptCovers(rootScripts.test, ws1Test), `root test misses ${ws1Test}`);
    assert.ok(scriptCovers(rootScripts["test:v2"], ws1Test), `root test:v2 misses ${ws1Test}`);
  }
  for (const localTest of [
    "test/ws1-pause/pause-store.test.mjs",
    "test/ws1-pause/pause-e2e.test.mjs",
    "test/ws1-pause/stop-launch.test.mjs",
    "test/ws1-server/installed-store.test.mjs",
    "test/ws1-server/waiting-http.test.mjs",
    "test/ws1-server/waiting-feed-acceptance.test.mjs",
    "test/ws2-scope/scope-card-store.test.mjs",
    "test/ws2-scope/scope-card-acceptance.test.mjs",
  ]) {
    assert.ok(scriptCovers(controlPlaneScripts.test, localTest), `control-plane test misses ${localTest}`);
  }

  assert.match(
    rootScripts.test,
    /(?:--workspace(?:=|\s+)|-w\s*)@seos\/console\b/,
    "root npm test must run the console workspace suite",
  );
  for (const consoleTest of [
    "test/ws1-page/capture-console.test.mjs",
    "test/ws2-review/checks.test.mjs",
    "test/ws2-review/readiness.test.mjs",
    "test/ws2-review/review.integration.test.mjs",
    "test/ws1-rename/rename.test.mjs",
    "test/ws2-one/epic-rows.test.mjs",
    "test/ws2-one/epic-rows-api.test.mjs",
    "test/ws2-one/epic-rows-ssr.test.mjs",
    "test/ws2-one/epic-rows-browser.test.mjs",
    "test/m1/ac-001-console.test.mjs",
    "test/m1/ac-001-api.test.mjs",
    "test/m1/ac-001-epic-rows.test.mjs",
    "test/ws2-restore/restore-controller.test.mjs",
    "test/ws2-restore/restore-button.test.mjs",
    "test/acceptance/m1.test.mjs",
    "test/acceptance/m1-screenshots-review.test.mjs",
    "test/acceptance/m1-harness.test.mjs",
  ]) {
    assert.ok(scriptCovers(consoleScripts.test, consoleTest), `console test misses ${consoleTest}`);
  }
  assert.match(consoleScripts["review:ui"], /scripts\/review-ui\.mjs/);
  const reviewUi = read("packages/console/scripts/review-ui.mjs");
  assert.match(reviewUi, /from "\.\.\/src\/ws1-page\/index\.mjs"/);
  assert.match(reviewUi, /from "\.\.\/src\/ws2-review\/index\.mjs"/);
  assert.match(reviewUi, /captureConsolePages/);
  assert.match(reviewUi, /captureConsolePages\(\{ outDir, panelFailures \}\)/);
  assert.match(reviewUi, /if \(panelFailures\.length\)[\s\S]*process\.exitCode = 1/);
  assert.match(reviewUi, /runTwoPageReview/);
  assert.match(consoleScripts["test:e2e"], /playwright/);
  assert.match(read("packages/console/e2e/panels.review.spec.mjs"), /checkPanel/);
  const capture = read("packages/console/src/ws1-page/capture.mjs");
  assert.match(capture, /await checkPanel\(page, errors\)/);
  assert.match(capture, /panelFailures\.push/);
  assert.match(macWorkerScripts.test, /test\/\*\/\*\.test\.mjs/);

  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /^\s*- run: npm test\s*$/m);
  assert.match(ci, /^\s*- run: npm run test:v2\s*$/m);
  assert.match(ci, /- name: Console scaffold tests\s+run: npm test\s+working-directory: packages\/console/);
  assert.match(ci, /- name: Mac worker scaffold tests\s+run: npm test\s+working-directory: packages\/mac-worker/);
  assert.match(ci, /- name: Console type-check\s+run: npx tsc -b\s+working-directory: packages\/console/);
  assert.match(
    ci,
    /npx playwright install --with-deps chromium[\s\S]*?- run: npm test/,
    "CI must install Playwright's Chromium before the root npm test gate",
  );

  const screenshotsTest = read("packages/console/test/acceptance/m1-screenshots-review.test.mjs");
  assert.doesNotMatch(screenshotsTest, /test\.skip\s*\(/, "M1 console acceptance tests are still skipped");

  const waitingAcceptance = read("packages/control-plane/test/v2/m1-waiting-feed-acceptance.test.mjs");
  assert.doesNotMatch(
    waitingAcceptance,
    /test\.skip\s*\(/,
    "M1 waiting-feed and scope-card acceptance tests are still skipped",
  );

  for (const enabledTest of [
    "packages/console/test/m1/ac-001-console.test.mjs",
    "packages/console/test/m1/ac-001-api.test.mjs",
    "packages/console/test/m1/ac-001-epic-rows.test.mjs",
  ]) {
    assert.doesNotMatch(
      read(enabledTest),
      /test\.skip\s*\(/,
      `M1 Epics acceptance test ${enabledTest} is still skipped`,
    );
  }
});

test("M1 Epics wiring serves the canonical summary, redirect and one-row table", () => {
  const routes = read("packages/control-plane/src/v2/routes.mjs");
  assert.match(routes, /summaryPath === "\/v1\/epics-summary" \|\| summaryPath === "\/v1\/portfolio"/);
  assert.match(routes, /store\.getPortfolio\(\)/);

  const app = read("packages/console/src/App.tsx");
  assert.match(app, /<Route path="epics" element=\{<EpicsPage \/>\} \/>/);
  assert.match(app, /<Route path="portfolio" element=\{<Navigate to="\/epics" replace \/>\} \/>/);

  const epics = read("packages/console/src/pages/Epics.tsx");
  assert.match(epics, /import \{ EpicRows \} from "\.\.\/ws2-one\/EpicRows"/);
  assert.match(epics, /<EpicRows\b/);
  assert.match(epics, /EPICS_SUMMARY_PATH/);
  assert.doesNotMatch(epics, /\/v1\/portfolio/);
  assert.doesNotMatch(epics, /Portfolio/);

  const client = read("packages/console/src/api/client.ts");
  assert.match(client, /import \{ EPICS_SUMMARY_PATH \} from "\.\.\/ws1-rename\/index\.js"/);
  assert.match(client, /request<unknown>\(EPICS_SUMMARY_PATH\)/);

  const reviewSpec = read("packages/console/e2e/panels.review.spec.mjs");
  assert.match(reviewSpec, /runTwoPageReview\(/);
  assert.match(reviewSpec, /installFixtureRoutes/);
});

test("M1 router mounts the waiting feed and scope-gap card support on the v2 store", () => {
  const routes = read("packages/control-plane/src/v2/routes.mjs");
  assert.match(routes, /import \{ installWaitingSupport \} from "\.\.\/ws1-server\/index\.mjs"/);
  assert.match(routes, /import \{ installScopeCardSupport \} from "\.\.\/ws2-scope\/index\.mjs"/);
  assert.match(
    routes,
    /installScopeCardSupport\(\s*installWaitingSupport\(installPauseSupport\(createV2Store\(dbPath\)\)\)\s*\)/,
    "the router must compose scope-card support over waiting-feed and pause support",
  );
});

test("M1 reuses existing migrations and preserves existing config bindings", () => {
  const migrationsDir = join(ROOT, "packages/control-plane/migrations");
  const files = readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort();
  for (const used of [
    "001_v2_init.sql",
    "003_remote_launches.sql",
    "005_remote_launch_heartbeat.sql",
  ]) {
    assert.ok(files.includes(used), `reused migration missing: ${used}`);
  }
  assert.deepEqual(
    files.filter((file) => /pause|restore|m1|waiting|scope|feed|epic|rename/i.test(file)),
    [],
    "M1 must not add a migration file",
  );

  const doc = read(WIRING_DOC);
  assert.ok(
    (doc.match(/No new migration \(does not apply\)/g) || []).length >= 2,
    "wiring record must mark migrations as not applicable for every stream",
  );
  assert.match(
    read("docker-compose.v2.yml"),
    /SEOS_OWNER_TOKEN_SHA256:\s*\$\{SEOS_OWNER_TOKEN_SHA256:-\}/,
    "existing owner token digest binding must be preserved",
  );
  const rootTest = readJson("package.json").scripts.test;
  for (const existing of [
    "packages/control-plane/test/*.test.mjs",
    "packages/control-plane/test/v2/*.test.mjs",
    "packages/mac-worker/test/*.test.mjs",
  ]) {
    assert.ok(rootTest.includes(existing), `root npm test lost existing suite ${existing}`);
  }
});
