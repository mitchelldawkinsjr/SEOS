/**
 * M1 acceptance contract for the Command Center: the Restore action on a cancelled
 * stream calls the owner-only control-plane restore endpoint with a reason.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (relative) => readFileSync(join(pkgDir, relative), "utf8");

test.skip("AC-001: the console API client exposes an owner Restore call with a reason", () => {
  const client = read("src/api/client.ts");
  const match = client.match(/restoreWorkstream\s*:\s*\([^)]*\)\s*=>[\s\S]{0,600}/);
  assert.ok(match, "src/api/client.ts must expose restoreWorkstream");
  const block = match[0];
  assert.match(block, /\/v1\/workstreams\/\$\{encodeURIComponent\(id\)\}\/restore/);
  assert.match(block, /method:\s*["']POST["']/);
  assert.match(block, /actor:\s*["']owner["']/);
  assert.match(block, /reason/);
  assert.match(block, /JSON\.stringify/);
});

test.skip("AC-001: the stream row shows Restore for a cancelled stream and invokes the restore API", () => {
  const page = read("src/pages/EpicWorkspace.tsx");
  const labelIndex = page.search(/>\s*Restore\s*</);
  assert.ok(labelIndex >= 0, "EpicWorkspace must render a button labelled Restore");
  const beforeLabel = page.slice(Math.max(0, labelIndex - 1200), labelIndex);
  const canRestore = page.match(/const\s+canRestore\s*=\s*([^;]+);/);
  const cancelledGate =
    /cancelled/.test(canRestore?.[1] || "") ||
    /status\s*===\s*["']cancelled["']/.test(beforeLabel) ||
    /cancelled/.test(beforeLabel);
  assert.ok(cancelledGate, "Restore must be offered for cancelled streams");

  const restoreCall = page.match(/api\.restoreWorkstream\s*\([^)]*\)/);
  assert.ok(restoreCall, "the Restore action must call api.restoreWorkstream");
  const snippet = page.slice(restoreCall.index, restoreCall.index + 500);
  assert.match(snippet, /reason/, "the console Restore call must supply a reason");
  assert.match(page, /"restore"/, "the row action handler must include restore");
});
