import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyWorkstreamRisk, mapRoleToMatrixIntent, enforceRiskFloor, escalationFor, escalateIntent } from "../src/scheduler.mjs";

test("risk routing preserves cheap routine work and floors risky implementation", () => {
  const role = "implementer";
  assert.equal(classifyWorkstreamRisk({ role, title: "Update documentation" }), "routine");
  assert.equal(classifyWorkstreamRisk({ role, title: "Update documentation" }, { task: "Update links.\n\nOwn only your scope. Do not edit migration indexes." }), "routine");
  assert.equal(classifyWorkstreamRisk({ role, title: "Wire M2 work into indexes and CI" }), "complex");
  assert.equal(classifyWorkstreamRisk({ role, title: "Connect forms" }, { deliverable: "runtime" }), "complex");
  assert.equal(classifyWorkstreamRisk({ role, title: "Multi-module integration" }), "complex");
  assert.equal(classifyWorkstreamRisk({ role, title: "Tenant authorization and rollback" }), "critical");
  assert.equal(classifyWorkstreamRisk({ role: "reviewer", title: "Review authorization" }), "routine");
  assert.equal(enforceRiskFloor({ provider: "OpenCode Go", label: "DeepSeek Flash" }, "complex").label, "GLM 5.3");
  assert.equal(enforceRiskFloor({ provider: "OpenCode Go", label: "GLM 5.3" }, "critical").provider, "ChatGPT Plus");
  assert.equal(enforceRiskFloor({ provider: "Claude Pro", label: "Sonnet 5.5" }, "critical").label, "Sonnet 5.5");
});
test("the critical risk floor avoids spending the first repair on the existing model", () => {
  const initial = enforceRiskFloor({ role: "Routine implementation", label: "DeepSeek Flash", provider: "OpenCode Go" }, "critical");
  assert.equal(initial.label, "GPT-6.2 Sol");
  assert.equal(escalateIntent(initial, { "Escalation step 2": "Sonnet 5.5" }).label, "Sonnet 5.5");
});
test("security blocker immediately escalates, environmental failure does not", () => {
  const rejected = { type: "review_verdict", payload: { accepted: false, findings: [{ severity: "P1", basis: "security", blocking: true }] } };
  assert.equal(escalationFor([rejected]).level, 2);
  assert.equal(escalationFor([{ type: "blocker", payload: { code: "verification_env" } }]).level, 0);
  assert.equal(escalationFor([{ ...rejected, payload: { ...rejected.payload, findings: [{ severity: "P1", basis: "security", blocking: true, status: "verified" }] } }]).level, 0);
});
