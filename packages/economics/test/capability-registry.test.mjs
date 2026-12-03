import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  loadCapabilityRegistry,
  isRouteEnabled,
  admitModelId,
  findRouteForModel,
  summarizeProviderGates,
} from "../src/capability-registry.mjs";

describe("capability-registry", () => {
  it("loads fixture with OpenCode free route enabled and paid OFF", () => {
    const reg = loadCapabilityRegistry();
    assert.equal(reg.policy.autoEnablePaidRoutes, false);
    assert.equal(reg.policy.sandboxRuntime, "opencode");
    assert.equal(isRouteEnabled(reg, "bedrock/amazon.nova-micro-v1:0"), false);
    assert.equal(isRouteEnabled(reg, "opencode/big-pickle"), true);
    assert.equal(isRouteEnabled(reg, "opencode/go/glm-5.3"), true);
    assert.equal(isRouteEnabled(reg, "opencode/go/deepseek-flash"), true);
    const summary = summarizeProviderGates(reg);
    assert.ok(summary.enabledCount >= 3);
    assert.ok(summary.routeCount >= 3);
  });

  it("admits enabled Go/free models and denies Bedrock", () => {
    const reg = loadCapabilityRegistry();
    assert.equal(admitModelId(reg, "opencode-go/glm-5.3").ok, true);
    assert.equal(admitModelId(reg, "opencode/big-pickle").ok, true);
    assert.equal(
      admitModelId(reg, "opencode/deepseek-v4.1-flash-free").ok,
      true,
      "fallback free maps through DeepSeek Go route"
    );
    assert.equal(findRouteForModel(reg, "opencode/deepseek-v4.1-flash-free")?.routeId, "opencode/go/deepseek-flash");
    const denied = admitModelId(reg, "amazon.nova-micro-v1:0");
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "route_disabled");
    assert.equal(admitModelId(reg, "opencode/flint-40b-free").ok, false);
  });
});
