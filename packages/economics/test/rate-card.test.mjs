import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateApiEquivalentMicros, matchRateCard } from "../src/rate-card.mjs";

test("rate card matches matrix models", () => {
  assert.equal(matchRateCard("opencode-go/glm-5.3")?.label, "GLM API-eq");
  assert.equal(matchRateCard("sonnet")?.label, "Sonnet list");
  assert.equal(matchRateCard("gpt-6.2-sol")?.label, "Sol/Codex API-eq");
});

test("estimateApiEquivalentMicros prices tokens without inventing zeros", () => {
  const glm = estimateApiEquivalentMicros("opencode-go/glm-5.3", {
    inputTotal: 1_000_000,
    cacheRead: 0,
    output: 100_000,
  });
  assert.ok(glm);
  assert.equal(glm.micros, Math.round((1 * 0.5 + 0.1 * 1.8) * 1e6));
  assert.equal(estimateApiEquivalentMicros("mystery-model", { inputTotal: 10, output: 1 }), null);
  assert.equal(estimateApiEquivalentMicros("sonnet", {}), null);
});
