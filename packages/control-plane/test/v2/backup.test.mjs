import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { backupV2Db, restoreV2Db } from "../../src/v2/db.mjs";

test("daily backup is restorable and keeps only the newest N days", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-backup-"));
  try {
    const store = createV2Store(join(dir, "live.sqlite"));
    store.recordNotice("before-backup", "ready");
    const day = (d) => new Date(`2026-12-${String(d).padStart(2, "0")}T03:00:00Z`);
    for (let d = 1; d <= 5; d++) await backupV2Db(store.db, join(dir, "b"), { keep: 3, now: day(d) });
    assert.deepEqual(readdirSync(join(dir, "b")).sort(), [
      "seos-v2-2026-12-03.sqlite",
      "seos-v2-2026-12-04.sqlite",
      "seos-v2-2026-12-05.sqlite",
    ]);
    store.recordNotice("after-backup", "ready");
    const restored = restoreV2Db(join(dir, "b", "seos-v2-2026-12-05.sqlite"), join(dir, "restored.sqlite"));
    const has = (k) => Boolean(restored.prepare("SELECT 1 FROM notices WHERE key = ?").get(k));
    assert.equal(has("before-backup"), true);
    assert.equal(has("after-backup"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
