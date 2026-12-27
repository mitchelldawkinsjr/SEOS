import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PNG } from "playwright-core/lib/utilsBundle";
import {
  assertAxeCoverage,
  assertCleanRun,
  inspectScreenshots,
  loadReviewArtifacts,
  runReviewCommandOnce,
} from "../fixtures/m1-review.mjs";

function temporaryDirectory(t) {
  const root = mkdtempSync(join(tmpdir(), "m1-regression-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// Exercise the real npm CLI without binding a TCP port in the test sandbox.
function invoke(source, env = {}) {
  return runReviewCommandOnce({
    source,
    env,
    startSentinel: () => ({ url: "http://127.0.0.1:1", hits: [], close() {} }),
  });
}

function project(t) {
  const source = temporaryDirectory(t);
  mkdirSync(join(source, "review/out"), { recursive: true });
  writeFileSync(join(source, "package.json"), JSON.stringify({
    scripts: { "review:ui": "node review.cjs" },
  }));
  writeFileSync(join(source, "review.cjs"), `
    const fs = require("node:fs");
    fs.writeFileSync("review/out/report.json", JSON.stringify({ findings: [], cwd: process.cwd() }));
    console.log(process.cwd());
    process.exitCode = Number(process.env.TEST_EXIT ?? 0);
  `);
  return source;
}

test("AC-001 F-001 accepts a successful command and rejects failure or control-plane traffic", async (t) => {
  const source = project(t);
  const success = await invoke(source);
  assertCleanRun(success);
  const failed = await invoke(source, { TEST_EXIT: "7" });
  assert.throws(() => assertCleanRun(failed), /code=7/);
  assert.throws(() => assertCleanRun({ ...success, controlPlaneHits: [{}] }), /control plane/);
});

test("AC-001 F-002 requires separate decodable captures for epics and epic workspace", (t) => {
  const root = temporaryDirectory(t);
  for (const [size, width] of [["desktop", 1440], ["phone", 390]]) {
    const png = PNG.sync.write(new PNG({ width, height: 900 }));
    writeFileSync(join(root, `epics-epic-workspace-${size}.png`), png);
    const invalid = Buffer.alloc(1024);
    png.copy(invalid, 0, 0, 24);
    writeFileSync(join(root, `runtime-${size}.png`), invalid);
  }
  const captures = inspectScreenshots(root).entries;
  assert.deepEqual(captures.map(({ route }) => route), ["epic-workspace", "epic-workspace"]);
  for (const { viewport, screenshot } of captures) {
    const png = readFileSync(screenshot.file);
    writeFileSync(join(root, `epics-${viewport}.png`), png);
    writeFileSync(join(root, `runtime-${viewport}.png`), png);
  }
  const separate = inspectScreenshots(root).entries;
  assert.equal(separate.length, 6);
  assert.equal(new Set(separate.map(({ screenshot }) => screenshot.file)).size, 6);
});

test("AC-001 F-003 requires violations arrays and the independently observed axe rule", (t) => {
  const root = temporaryDirectory(t);
  // axe-core 4.11.4, axe.run(document, {runOnly: ["button-name"]}) on <button></button>.
  const expected = ["button-name"];
  function report(results, omitPhoneRule = false) {
    const axe = ["runtime", "epic-workspace"].flatMap((page) =>
      ["desktop", "phone"].map((size) => {
        if (omitPhoneRule && page === "epic-workspace" && size === "phone") {
          return { page, size, violations: [] };
        }
        return { page, size, ...results };
      }));
    writeFileSync(join(root, "report.json"), JSON.stringify({ axe }));
    return loadReviewArtifacts({ root });
  }
  assert.throws(() => assertAxeCoverage(report({ checks: [{ id: "color-contrast" }] })), /missing axe/);
  assert.throws(() => assertAxeCoverage(report({ violations: [] }), expected), /missing button-name/);
  const failingFixture = { violations: [{ id: "button-name" }] };
  assert.throws(
    () => assertAxeCoverage(report(failingFixture, true), expected),
    /missing button-name for epic-workspace at phone/,
  );
  assertAxeCoverage(report(failingFixture), expected);
});

test("AC-001 F-004 concurrent commands preserve existing review files and isolate results", async (t) => {
  const source = project(t);
  const files = ["review/axe.json", "review/out/report.json"].map((name) => join(source, name));
  for (const file of files) writeFileSync(file, "original");
  const runs = await Promise.all([invoke(source), invoke(source)]);
  for (const file of files) assert.equal(readFileSync(file, "utf8"), "original");
  const paths = runs.map(({ run }) => run.stdout.trim());
  assert.notEqual(paths[0], paths[1]);
  for (const path of paths) assert.equal(existsSync(path), false);
  for (const result of runs) {
    assertCleanRun(result);
    assert.deepEqual(result.review.sources, ["report.json"]);
  }
});
