import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateApiEquivalentMicros, matchRateCard } from "../src/rate-card.mjs";

test("rate card matches matrix models to posted list labels", () => {
  assert.equal(matchRateCard("opencode-go/glm-5.3")?.label, "GLM-5.3 list");
  assert.equal(matchRateCard("sonnet")?.label, "Sonnet 5.5 list");
  assert.equal(matchRateCard("opus-5.5")?.label, "Opus 5.5 list");
  assert.equal(matchRateCard("gpt-6.2-sol")?.label, "GPT-6.2 Sol list");
  assert.equal(matchRateCard("gpt-6.2-astra")?.label, "GPT-6.2 Astra list");
  assert.equal(matchRateCard("gpt-5.3-codex")?.label, "Codex list");
  assert.equal(matchRateCard("deepseek-flash")?.label, "DeepSeek Flash list");
  // Versioned ids as OpenCode Go reports them must not fall through to the V3 row.
  assert.equal(matchRateCard("deepseek-v4.1-flash")?.label, "DeepSeek Flash list");
  assert.equal(matchRateCard("opencode-go/deepseek-v4.1-flash")?.label, "DeepSeek Flash list");
  assert.equal(matchRateCard("deepseek-v3")?.label, "DeepSeek V3 list");
});

test("estimateApiEquivalentMicros uses posted $/MTok list rates", () => {
  const glm = estimateApiEquivalentMicros("opencode-go/glm-5.3", {
    inputTotal: 1_000_000,
    cacheRead: 0,
    output: 100_000,
  });
  assert.ok(glm);
  // 1M * $1.40 + 0.1M * $4.40
  assert.equal(glm.micros, Math.round((1 * 1.4 + 0.1 * 4.4) * 1e6));
  assert.equal(glm.inPerM, 1.4);
  assert.equal(glm.outPerM, 4.4);

  const astra = estimateApiEquivalentMicros("gpt-6.2-astra", {
    inputTotal: 1_000_000,
    cacheRead: 500_000,
    output: 100_000,
  });
  assert.ok(astra);
  // uncached 0.5M * $8 + cache 0.5M * $0.40 + 0.1M * $40
  assert.equal(astra.micros, Math.round((0.5 * 8 + 0.5 * 0.4 + 0.1 * 40) * 1e6));

  assert.equal(estimateApiEquivalentMicros("mystery-model", { inputTotal: 10, output: 1 }), null);
  assert.equal(estimateApiEquivalentMicros("sonnet", {}), null);
});
