import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";

test("auto-merge defaults off, owner can toggle, agents cannot", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-am-"));
  const store = createV2Store(join(dir, "a.sqlite"), { orgId: "org_am" });
  try {
    assert.equal(store.getAutoMerge(), false);
    assert.equal(store.getCapabilities().autoMerge, false);
    assert.equal(store.setAutoMerge(true, { actor: "owner" }).autoMerge, true);
    assert.equal(store.getAutoMerge(), true);
    assert.equal(store.getCapabilities().autoMerge, true);
    assert.match(store.getCapabilities().notes.join(" "), /Auto-merge ON/);
    assert.equal(store.setAutoMerge(false, { actor: "owner" }).autoMerge, false);
    assert.throws(
      () => store.setAutoMerge(true, { actor: "agent:reviewer" }),
      (err) => err.code === "E08"
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
