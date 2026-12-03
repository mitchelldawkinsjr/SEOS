import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store, billingModeForProvider, launchUsageObservation } from "../../src/v2/store.mjs";
import { createScheduler } from "@seos/core/scheduler";
import { createMockAdapter } from "@seos/adapter-mock";

const USAGE = {
  source: "opencode",
  uncachedInput: 150,
  inputTotal: 3160,
  cacheRead: 3000,
  cacheWrite: 10,
  output: 30,
  reasoningSubset: 2,
  reportedCostMicros: 30000,
  provenance: "opencode-step_finish",
  confidence: "reported",
};

test("billing mode: subscriptions vs metered vs unknown", () => {
  assert.equal(billingModeForProvider("OpenCode Go"), "subscription");
  assert.equal(billingModeForProvider("Claude Pro"), "subscription");
  assert.equal(billingModeForProvider("ChatGPT Plus"), "subscription");
  assert.equal(billingModeForProvider("Metered API reserve"), "metered");
  assert.equal(billingModeForProvider("Bedrock"), "metered");
  assert.equal(billingModeForProvider(null), "unknown");
});

test("subscription price is an estimate, never cash; metered carries the charge; unknown stays null", () => {
  const row = (provider) => ({ id: "rl_1", correlation_id: "c1", epic_id: "e", workstream_id: "w", intent_json: JSON.stringify({ provider, role: "implementer", workstreamKey: "M" }) });
  const sub = launchUsageObservation("org", row("OpenCode Go"), { ok: true, model: "m", usage: USAGE }, "t");
  assert.equal(sub.actualChargeMicros, null);
  assert.equal(sub.estimatedChargeMicros, 30000);
  assert.equal(sub.billingMode, "subscription");
  const met = launchUsageObservation("org", row("Metered API reserve"), { ok: true, usage: USAGE }, "t");
  assert.equal(met.actualChargeMicros, 30000);
  const partial = launchUsageObservation("org", row("Claude Pro"), { ok: true, usage: { output: 5 } }, "t");
  assert.deepEqual(
    [partial.inputTotal, partial.cacheRead, partial.estimatedChargeMicros, partial.confidence],
    [null, null, null, "partial"],
  );
  const sonnetFill = launchUsageObservation(
    "org",
    row("Claude Pro"),
    { ok: true, model: "sonnet", usage: { output: 5 } },
    "t",
  );
  assert.ok(sonnetFill.estimatedChargeMicros > 0, "rate-card fills sonnet when provider omits price");
  assert.equal(launchUsageObservation("org", row("x"), { ok: true }, "t"), null);

  const freeGo = launchUsageObservation(
    "org",
    row("OpenCode Go"),
    {
      ok: true,
      model: "opencode-go/glm-5.3",
      usage: { ...USAGE, reportedCostMicros: 0, provenance: "opencode-step_finish" },
    },
    "t"
  );
  assert.equal(freeGo.actualChargeMicros, null);
  assert.ok(freeGo.estimatedChargeMicros > 0);
  assert.match(freeGo.provenance, /rate-card/);
});

test("completing a remote launch records its usage once, attributed to the workstream", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-usage-"));
  const store = createV2Store(join(dir, "u.sqlite"), { orgId: "org_usage" });
  try {
    const epic = store.createEpic({ title: "U", objective: "u" });
    store.proposePlan(epic.id, { objective: "u", workstreams: [{ key: "M", role: "implementer", scopeGlobs: ["src/**"] }], dependencies: [] });
    store.approvePlan(epic.id, { actor: "owner" });
    store.upsertWorkerHeartbeat({ id: "mac-1", busy: false });
    const scheduler = createScheduler({ store, adapter: createMockAdapter(), execution: "remote" });
    await scheduler.tick({ holder: "t" });
    const launch = store.claimRemoteLaunch("mac-1");
    const budgetsBefore = store.getBudgets().unknownExposureUsd;
    const result = { ok: true, runRef: "r1", state: "terminal", model: "opencode-go/glm-5.3", usage: USAGE };
    store.completeRemoteLaunch(launch.id, result, { workerId: "mac-1" });
    store.completeRemoteLaunch(launch.id, result, { workerId: "mac-1" }); // duplicate report
    const usage = store.getUsage();
    assert.equal(usage.length, 1);
    const u = usage[0];
    assert.equal(u.workstreamKey, "M");
    assert.equal(u.epicId, epic.id);
    assert.equal(u.modelId, "opencode-go/glm-5.3");
    assert.equal(u.cacheRead, 3000);
    assert.equal(u.usageClass, "work");
    assert.equal(store.getBudgets().unknownExposureUsd, budgetsBefore, "subscription runs add no unknown exposure");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
