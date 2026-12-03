import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCapabilityRegistry, isRouteEnabled } from "../src/capability-registry.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const POLICY = join(ROOT, "docs/specs/seos-v2/fixtures/owner-budget-policy.json");

describe("owner-budget-policy", () => {
  it("records final v3 matrix $50–$100 with optional Bedrock off", () => {
    const policy = JSON.parse(readFileSync(POLICY, "utf8"));
    assert.equal(policy.schemaVersion, 3);
    assert.equal(policy.totals.monthlyMinUsd, 50);
    assert.equal(policy.totals.monthlyMaxUsd, 100);
    assert.equal(policy.totals.fixedFloorUsd, 50);
    assert.equal(policy.totals.optionalBedrockMaxUsd, 20);
    assert.equal(policy.totals.optionalMeteredReserveMaxUsd, 30);
    assert.equal(policy.enforcement.e37InitialPilotSliceUsd, 5);
    assert.equal(policy.enforcement.bedrockEnabled, false);

    const byName = Object.fromEntries(policy.providers.map((p) => [p.provider, p]));
    assert.equal(byName["OpenCode Go"].monthlyCostUsd, 10);
    assert.deepEqual(byName["OpenCode Go"].models, ["GLM 5.3", "DeepSeek Flash"]);
    assert.equal(byName["Claude Pro"].monthlyCostUsd, 20);
    assert.equal(byName["ChatGPT Plus"].monthlyCostUsd, 20);
    assert.deepEqual(byName["Amazon Bedrock"].monthlyCostUsd, { min: 0, max: 20 });
    assert.equal(byName["SEOS + Cezar"].monthlyCostUsd, 0);

    const reg = loadCapabilityRegistry();
    assert.equal(reg.policy.proposedBedrockSubcapUsd, 20);
    assert.equal(isRouteEnabled(reg, "bedrock/amazon.nova-micro-v1:0"), false);
  });
});
