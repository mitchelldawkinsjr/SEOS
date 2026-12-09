import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  resolveOpenCodeModel,
  resolveModelForRole,
  isBlockedPaidProviderModel,
} from "../src/models.mjs";

describe("opencode go catalog", () => {
  it("falls back to free DeepSeek when Go id missing", () => {
    const r = resolveOpenCodeModel({
      label: "DeepSeek Flash",
      availableModels: ["opencode/deepseek-v4.1-flash-free", "opencode/big-pickle"],
    });
    assert.equal(r.ok, true);
    assert.equal(r.modelId, "opencode/deepseek-v4.1-flash-free");
    assert.equal(r.source, "fallback_free");
  });

  it("prefers Go GLM id when present", () => {
    const r = resolveOpenCodeModel({
      label: "GLM 5.3",
      availableModels: ["opencode-go/glm-5.3", "opencode/big-pickle"],
    });
    assert.equal(r.modelId, "opencode-go/glm-5.3");
    assert.equal(r.source, "preferred");
  });

  it("maps coordinator role to DeepSeek catalog", () => {
    const r = resolveModelForRole("Coordinator", ["opencode/deepseek-v4.1-flash-free"]);
    assert.equal(r.ok, true);
    assert.equal(r.label, "DeepSeek Flash");
  });

  it("defaults generic implementation and verification to Flash, reserving explicit higher-risk for GLM", () => {
    const available = ["opencode-go/deepseek-v4.1-flash", "opencode-go/glm-5.3"];
    for (const role of ["implementer", "Frontend engineer", "Backend engineer", "Verification author"]) {
      assert.equal(resolveModelForRole(role, available).label, "DeepSeek Flash");
    }
    assert.equal(resolveModelForRole("Daily implementation", available).label, "DeepSeek Flash");
    assert.equal(resolveModelForRole("Higher-risk implementation", available).label, "GLM 5.3");
  });
  it("blocks bedrock/ergo ids", () => {
    assert.equal(isBlockedPaidProviderModel("us.amazon.ergo-1.0"), true);
    assert.equal(isBlockedPaidProviderModel("opencode/big-pickle"), false);
  });
});
