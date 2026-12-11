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
  assert.equal(enforceRiskFloor({ provider: "OpenCode Go", label: "DeepSeek Flash" }, "complex").label, "DeepSeek Flash", "complex starts cheap; review rejection escalates");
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

test("critical comes from the stream name and paths; sensitive description words start on Composer", () => {
  const role = "implementer";
  const ws38 = "WS38 — Client invitations (P0). Split from notifications so invite records can land with foundation work. Acceptance: invitation replay rejected; creator auth unaffected.";
  const ws24 = "WS24 — Client identity and architecture (P0). Separate Access audience, tenant-scoped D1 tables.";
  const ws32 = "WS32 — Content calendar (P0). Proposed publishing dates per tenant. Acceptance: no credential exposure.";
  const ws30 = "WS30 — Delivery batches and archive (P0). Weekly release batches and download audit.";
  assert.equal(classifyWorkstreamRisk({ role, title: ws38 }), "critical");
  assert.equal(classifyWorkstreamRisk({ role, title: ws24 }), "critical");
  assert.equal(classifyWorkstreamRisk({ role, title: ws32 }), "complex", "tenant/credential only in the description");
  assert.equal(classifyWorkstreamRisk({ role, title: "Calendar UI" }, { task: "Show entries. Keep tenant scope." }), "complex");
  assert.equal(classifyWorkstreamRisk({ role, title: "Calendar UI", scopeGlobs: ["apps/api/src/auth/**"] }), "critical", "owned path is sensitive");
  assert.equal(classifyWorkstreamRisk({ role, title: ws30 }), "routine");
});
