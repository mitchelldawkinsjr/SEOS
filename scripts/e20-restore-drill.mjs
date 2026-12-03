#!/usr/bin/env node
/**
 * Automated E20 restore drill for verify:v2 (mock-only, no VPS).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createV2Store } from "../packages/control-plane/src/v2/store.mjs";
import { restoreV2Db } from "../packages/control-plane/src/v2/db.mjs";

const dir = mkdtempSync(join(tmpdir(), "seos-e20-drill-"));
const dbPath = join(dir, "live.sqlite");
const backupPath = join(dir, "backup.sqlite");
const restorePath = join(dir, "restored.sqlite");

try {
  const store = createV2Store(dbPath, { orgId: "org_drill" });
  const epic = store.createEpic({ title: "E20 drill", objective: "backup" });
  store.proposePlan(epic.id, {
    objective: "backup",
    workstreams: [{ key: "A", scopeGlobs: ["a/**"] }],
    dependencies: [],
  });
  store.approvePlan(epic.id, { actor: "owner" });
  const ws = store.listWorkstreams({ epicId: epic.id })[0];
  const claim = store.claimWorkstream(ws.id);
  store.backupToFile(backupPath);
  store.close();

  const restoredDb = restoreV2Db(backupPath, restorePath);
  restoredDb.close();
  const restored = createV2Store(restorePath, { orgId: "org_drill" });
  const epic2 = restored.getEpic(epic.id);
  assert.ok(epic2, "epic survives restore");
  assert.equal(restored.listWorkstreams({ epicId: epic.id }).length, 1);
  assert.throws(
    () => restored.claimWorkstream(ws.id),
    (err) => err.code === "E04",
    "lease still held after restore — no duplicate claim"
  );
  assert.ok(claim.leaseId);
  restored.close();
  console.log(JSON.stringify({ ok: true, drill: "E20", epicId: epic.id }));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
