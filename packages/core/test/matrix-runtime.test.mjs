import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pickHarness } from "../src/matrix-runtime.mjs";
import { mapRoleToMatrixIntent, reviewerMatrixIntent } from "../src/scheduler.mjs";

const policy = {
  agentRouting: [
    { role: "Complex architect", preferredModel: "GPT-6.2 Astra", provider: "ChatGPT Plus" },
    { role: "Architect", preferredModel: "GPT-6.2 Sol", provider: "ChatGPT Plus" },
    { role: "Implementation and review", preferredModel: "Sonnet 5.5", provider: "Claude Pro" },
    { role: "Daily implementation", preferredModel: "GLM 5.3", provider: "OpenCode Go" },
    { role: "Complex autonomous workstreams", preferredModel: "Ergo", provider: "Amazon Bedrock" },
  ],
};

describe("matrix harness pick", () => {
  it("routes Architect to codex Sol", () => {
    const p = pickHarness({ role: "Architect", policy });
    assert.equal(p.harness, "codex");
    assert.equal(p.label, "GPT-6.2 Sol");
  });
  it("routes Complex architect to codex Astra", () => {
    const p = pickHarness({
      role: "Complex architect",
      label: "GPT-6.2 Astra",
      provider: "ChatGPT Plus",
      policy,
    });
    assert.equal(p.harness, "codex");
    assert.equal(p.label, "GPT-6.2 Astra");
  });
  it("routes Implementation and review to claude", () => {
    const p = pickHarness({ role: "Implementation and review", policy });
    assert.equal(p.harness, "claude");
  });
  it("routes Composer / Cursor intents to the cursor harness", () => {
    assert.deepEqual(pickHarness({ role: "Daily implementation", label: "Composer", policy }), { harness: "cursor", label: "Composer", provider: "Cursor Pro+" });
    assert.equal(pickHarness({ role: "Daily implementation", provider: "Cursor Pro+", label: "Composer Fast", policy }).label, "Composer Fast");
  });
  it("routes Daily implementation to opencode", () => {
    const p = pickHarness({ role: "Daily implementation", policy });
    assert.equal(p.harness, "opencode");
  });
  it("honors explicit GLM escalation even when role defaults to Flash", () => {
    const flashPolicy = { agentRouting: [{ role: "Verification author", preferredModel: "DeepSeek Flash", provider: "OpenCode Go" }] };
    assert.equal(pickHarness({ role: "Verification author", label: "GLM 5.3", provider: "OpenCode Go", policy: flashPolicy }).label, "GLM 5.3");
    assert.equal(pickHarness({ role: "implementer", policy }).label, "DeepSeek Flash");
  });
  it("routes Bedrock complex work to bedrock deny harness", () => {
    const p = pickHarness({ role: "Complex autonomous workstreams", policy });
    assert.equal(p.harness, "bedrock");
  });
});

describe("mapRoleToMatrixIntent", () => {
  it("maps complex architect to Astra before Bedrock complex", () => {
    const a = mapRoleToMatrixIntent("complex-architect");
    assert.equal(a.label, "GPT-6.2 Astra");
    assert.equal(a.provider, "ChatGPT Plus");
    assert.equal(a.role, "Complex architect");
  });
  it("maps plain architect to Sol", () => {
    const a = mapRoleToMatrixIntent("architect");
    assert.equal(a.label, "GPT-6.2 Sol");
    assert.equal(a.provider, "ChatGPT Plus");
  });
  it("maps complex autonomous (non-architect) to Ergo", () => {
    const a = mapRoleToMatrixIntent("complex autonomous");
    assert.equal(a.label, "Ergo");
    assert.equal(a.provider, "Amazon Bedrock");
  });
  it("routine reviews go to Sol, complex reviews to Sonnet; implementers to Flash unless explicitly complex", () => {
    assert.equal(mapRoleToMatrixIntent("reviewer").label, "GPT-6.2 Sol");
    assert.equal(mapRoleToMatrixIntent("reviewer", { tier: "complex" }).label, "Sonnet 5.5");
    assert.equal(mapRoleToMatrixIntent("complex-reviewer").label, "Sonnet 5.5");
    assert.equal(mapRoleToMatrixIntent("implementer").label, "DeepSeek Flash");
    assert.equal(mapRoleToMatrixIntent("implementer", { tier: "daily" }).label, "DeepSeek Flash");
    assert.equal(mapRoleToMatrixIntent("implementer", { tier: "complex" }).label, "GLM 5.3");
    assert.equal(mapRoleToMatrixIntent("verification-author").label, "DeepSeek Flash");
    assert.equal(mapRoleToMatrixIntent("verification-author", { tier: "complex" }).label, "GLM 5.3");
    assert.equal(mapRoleToMatrixIntent("implementer", { tier: "routine" }).label, "DeepSeek Flash");
    assert.equal(mapRoleToMatrixIntent("learning-analyst").label, "GPT-6.2 Sol");
  });
  it("SEOS_V2_REVIEWER_FALLBACK=codex routes reviewer to Sol", () => {
    const prev = process.env.SEOS_V2_REVIEWER_FALLBACK;
    process.env.SEOS_V2_REVIEWER_FALLBACK = "codex";
    try {
      const a = reviewerMatrixIntent();
      assert.equal(a.label, "GPT-6.2 Sol");
      assert.equal(a.provider, "ChatGPT Plus");
      assert.equal(mapRoleToMatrixIntent("reviewer", { tier: "complex" }).label, "GPT-6.2 Sol");
    } finally {
      if (prev === undefined) delete process.env.SEOS_V2_REVIEWER_FALLBACK;
      else process.env.SEOS_V2_REVIEWER_FALLBACK = prev;
    }
  });

  it("SEOS_V2_REVIEWER_FALLBACK=opencode routes reviewer to GLM", () => {
    const prev = process.env.SEOS_V2_REVIEWER_FALLBACK;
    process.env.SEOS_V2_REVIEWER_FALLBACK = "opencode";
    try {
      const a = mapRoleToMatrixIntent("reviewer", { tier: "complex" });
      assert.equal(a.label, "GLM 5.3");
      assert.equal(a.provider, "OpenCode Go");
    } finally {
      if (prev === undefined) delete process.env.SEOS_V2_REVIEWER_FALLBACK;
      else process.env.SEOS_V2_REVIEWER_FALLBACK = prev;
    }
  });
});

it("matrix settings report whether Composer rows run on Cursor or their GLM fallback", async () => {
  const { modelMatrixSettings } = await import("../src/model-matrix.mjs");
  const prev = process.env.SEOS_V2_CURSOR_LIVE;
  try {
    delete process.env.SEOS_V2_CURSOR_LIVE;
    const off = modelMatrixSettings();
    assert.equal(off.cursorLive, false);
    assert.equal(off.cursorFallbackLabel, "GLM 5.3");
    process.env.SEOS_V2_CURSOR_LIVE = "1";
    assert.equal(modelMatrixSettings().cursorLive, true);
  } finally {
    if (prev === undefined) delete process.env.SEOS_V2_CURSOR_LIVE;
    else process.env.SEOS_V2_CURSOR_LIVE = prev;
  }
});
