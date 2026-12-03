import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  admitPaidSpend,
  loadOwnerBudgetPolicy,
  resolveRoleRoute,
  summarizeOwnerBudget,
} from "../src/owner-budget.mjs";

describe("owner-budget admission", () => {
  it("denies Bedrock while disabled and allows after enable", () => {
    const policy = loadOwnerBudgetPolicy();
    const denied = admitPaidSpend({ provider: "Amazon Bedrock", amountUsd: 1 }, policy);
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "bedrock_disabled");

    const enabled = structuredClone(policy);
    enabled.enforcement.bedrockEnabled = true;
    const ok = admitPaidSpend(
      { provider: "bedrock", amountUsd: 3, pilotSlice: true },
      enabled
    );
    assert.equal(ok.ok, true);

    const overPilot = admitPaidSpend(
      { provider: "Ergo", amountUsd: 6, pilotSlice: true },
      enabled
    );
    assert.equal(overPilot.ok, false);
    assert.equal(overPilot.code, "e37_slice_cap");
  });

  it("resolves architect roles to ChatGPT Plus Sol/Astra", () => {
    const architect = resolveRoleRoute("Architect");
    assert.equal(architect.provider, "ChatGPT Plus");
    assert.equal(architect.preferredModel, "GPT-6.2 Sol");
    const complex = resolveRoleRoute("Complex architect");
    assert.equal(complex.provider, "ChatGPT Plus");
    assert.equal(complex.preferredModel, "GPT-6.2 Astra");
    const summary = summarizeOwnerBudget();
    assert.equal(summary.monthlyMinUsd, 50);
    assert.equal(summary.monthlyMaxUsd, 100);
  });
});
