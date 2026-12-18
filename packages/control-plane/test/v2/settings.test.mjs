import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";

test("settings view reports each value with where it comes from", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-settings-"));
  const store = createV2Store(join(dir, "settings.sqlite"));
  try {
    const byKey = (env) => Object.fromEntries(store.getSettings({ env }).settings.map((s) => [s.key, s]));

    let s = byKey({});
    assert.equal(s.maxConcurrentWorkstreams.value, 3);
    assert.equal(s.maxConcurrentWorkstreams.source, "policy");
    assert.deepEqual([s.autoMerge.value, s.autoMerge.source], [false, "default"]);
    assert.deepEqual([s.codexFallback.value, s.codexFallback.source], ["off", "default"]);
    assert.equal(s.schedulerAuto.value, true);
    // The cap, milestone auto-approve and the three fallbacks can be changed here; spend and scheduler timing can't.
    assert.deepEqual(
      Object.values(s).filter((row) => row.editable).map((row) => row.key).sort(),
      ["agentApprovals", "codexFallback", "maxConcurrentWorkstreams", "milestoneAutoApprove", "opencodeFallback", "reviewerFallback"],
    );

    store.setAutoScope(true);
    s = byKey({ SEOS_V2_CODEX_FALLBACK: "Claude", SEOS_V2_SCHEDULER_AUTO: "0", SEOS_V2_SCHEDULER_INTERVAL_MS: "30000" });
    assert.deepEqual([s.autoScope.value, s.autoScope.source], [true, "owner"]);
    assert.deepEqual([s.codexFallback.value, s.codexFallback.source], ["claude", "environment"]);
    assert.equal(s.codexFallback.envKey, "SEOS_V2_CODEX_FALLBACK");
    assert.equal(s.schedulerAuto.value, false);
    assert.equal(s.schedulerIntervalMs.value, 30000);

    const text = JSON.stringify(store.getSettings({ env: { PLANE_API_KEY: "secret-xyz", GITHUB_TOKEN: "ghp_secret" } }));
    assert.ok(!text.includes("secret"), "settings never echo secrets");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
