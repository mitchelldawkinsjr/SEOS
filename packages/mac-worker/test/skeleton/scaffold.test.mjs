/**
 * Scaffold contract for packages/mac-worker.
 *
 * These assertions guard the runnable skeleton itself — manifest, environment
 * config, entry point, and the src/<area> + test/<area> layout — so a missing
 * or mis-wired scaffold fails `npm test` without needing a live control plane.
 * Feature slices add their own tests under test/<area>/.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (relative) => readFileSync(join(pkgDir, relative), "utf8");

test("package manifest declares the worker scripts and workspace identity", () => {
  const manifest = JSON.parse(read("package.json"));
  assert.equal(manifest.name, "@seos/mac-worker");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.main, "./src/worker.mjs");
  assert.equal(manifest.bin?.["seos-mac-worker"], "./src/worker.mjs");
  for (const script of ["start", "test"]) {
    assert.ok(manifest.scripts?.[script], `missing script: ${script}`);
  }
  assert.match(manifest.scripts.test, /test\/\*\.test\.mjs/);
  assert.match(manifest.scripts.test, /test\/\*\/\*\.test\.mjs/);
  assert.match(manifest.engines?.node ?? "", />=\s*20/);
});

test("environment config is documented for the runnable skeleton", () => {
  const example = read(".env.example");
  assert.match(example, /^CONTROL_PLANE_URL=/m);
  assert.match(example, /^CONTROL_PLANE_TOKEN=/m);
  assert.match(example, /^SEOS_WORKER_ID=/m);
});

test("entry point is executable and wires the worker client", () => {
  const entry = join(pkgDir, "src", "worker.mjs");
  assert.ok(existsSync(entry), "missing src/worker.mjs");
  const worker = read("src/worker.mjs");
  assert.match(worker, /^#!\/usr\/bin\/env node/);
  assert.match(worker, /createControlPlaneClient/);
  assert.match(worker, /CONTROL_PLANE_URL is required/);
});

test("CI runs the mac worker package tests", () => {
  const ci = readFileSync(
    join(pkgDir, "..", "..", ".github", "workflows", "ci.yml"),
    "utf8",
  );
  assert.match(ci, /run: npm test\s+working-directory: packages\/mac-worker/);
});

test("src and test use the area layout feature slices fill", () => {
  assert.ok(existsSync(join(pkgDir, "src")), "missing src/");
  assert.ok(existsSync(join(pkgDir, "test")), "missing test/");
  assert.ok(existsSync(join(pkgDir, "test", "skeleton")), "missing test/skeleton");
});
