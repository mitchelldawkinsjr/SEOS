import { test } from "node:test";
import assert from "node:assert/strict";
import { computeIntelligence, repeatReason } from "../../src/v2/intelligence.mjs";

const ws = [
  { id: "a", role: "implementer", state: "merged" },
  { id: "b", role: "implementer", state: "awaiting_merge" },
  { id: "r", role: "reviewer", state: "completed" },
];
let seq = 0;
const ev = (workstream_id, type, payload) => ({ workstream_id, type, payload, sequence: ++seq });

test("no data → every metric unknown (null), never zero", () => {
  const m = computeIntelligence({});
  for (const k of ["firstPassAcceptance", "attemptsPerStream", "repeatedBlockerRate", "cacheHitRate", "sessionReuse", "acceptedPerHundredUsdApiEquivalent"]) {
    assert.equal(m[k], null, k);
  }
  assert.equal(m.verification.compliance, null);
});

test("metrics are reproducible from events, attempts and usage", () => {
  const m = computeIntelligence({
    workstreams: ws,
    attempts: [{ workstream_id: "a" }, { workstream_id: "b" }, { workstream_id: "b" }, { workstream_id: "r" }],
    events: [
      ev("a", "verification", { status: "passed" }),
      ev("a", "review_verdict", { accepted: true }),
      ev("b", "verification", { status: "failed" }),
      ev("b", "blocker", { code: "verification_failed" }),
      ev("b", "verification", { status: "passed" }),
      ev("b", "review_verdict", { accepted: false, structured: { schemaVersion: 1 }, findings: [{ id: "F-001", blocking: true }] }),
      ev("b", "review_verdict", { accepted: false, structured: { schemaVersion: 1 }, findings: [{ id: "F-001", blocking: true }, { id: "F-002", blocking: false }] }),
      ev("b", "review_verdict", { accepted: false, kind: "conflict" }),
      ev("b", "review_verdict", { accepted: true }),
    ],
    usage: [
      { inputTotal: 1000, cacheRead: 900, estimatedChargeMicros: 50_000_000 },
      { inputTotal: null, cacheRead: null, estimatedChargeMicros: 50_000_000 }, // unknown cache: excluded, not zero
    ],
  });
  assert.equal(m.implementerStreams, 2);
  assert.equal(m.acceptedStreams, 2);
  assert.equal(m.firstPassAcceptance, 0.5);
  assert.equal(m.attemptsPerStream, 1.5, "reviewer attempts are not implementation attempts");
  assert.equal(m.repeatedBlockerRate, 0.5, "F-001 raised twice out of two blocking findings");
  assert.deepEqual(m.verification, { passed: 2, failed: 1, env_failed: 0, not_configured: 0, compliance: 2 / 3 });
  assert.equal(m.cacheHitRate, 0.9);
  assert.equal(m.acceptedPerHundredUsdApiEquivalent, 2);
  const reasons = Object.fromEntries(m.repeatReasons.map((r) => [r.key, r.count]));
  assert.deepEqual(reasons, { review_changes: 2, implementation_defect: 1, integration: 1 });
});

test("session reuse counts fix-ups that resumed; unknown until one ran", () => {
  assert.equal(computeIntelligence({ workstreams: ws, events: [ev("a", "session", { eligible: false, resumed: false })] }).sessionReuse, null);
  const m = computeIntelligence({
    workstreams: ws,
    events: [ev("a", "session", { eligible: true, resumed: true }), ev("b", "session", { eligible: true, resumed: false }), ev("b", "escalation", { label: "Sonnet 5.5" })],
  });
  assert.equal(m.sessionReuse, 0.5);
  assert.equal(m.escalations, 1);
});

test("verification token share: review + tests-first tokens over all known tokens", () => {
  assert.equal(computeIntelligence({ usage: [{ inputTotal: 10, output: 0, usageClass: "unknown" }] }).verificationTokenShare, null);
  const m = computeIntelligence({
    usage: [
      { inputTotal: 600, output: 0, usageClass: "work" },
      { inputTotal: 300, output: 0, usageClass: "review" },
      { inputTotal: 100, output: 0, usageClass: "verification" },
      { inputTotal: null, output: 50, usageClass: "work" },
    ],
  });
  assert.equal(m.verificationTokenShare, 0.4);
});

test("A/B: first-pass acceptance and attempts by starting model", () => {
  const m = computeIntelligence({
    workstreams: ws,
    attempts: [{ workstream_id: "a" }, { workstream_id: "b" }, { workstream_id: "b" }],
    events: [
      ev("a", "review_verdict", { accepted: true }),
      ev("b", "review_verdict", { accepted: false, findings: [{ id: "F-001", blocking: true }] }),
      ev("b", "review_verdict", { accepted: true }),
    ],
    startingModels: { a: "Composer", b: "DeepSeek Flash" },
  });
  assert.deepEqual(m.firstPassByStartingModel.Composer, { reviewedStreams: 1, firstPass: 1, attempts: 1, firstPassAcceptance: 1, attemptsPerStream: 1 });
  assert.deepEqual(m.firstPassByStartingModel["DeepSeek Flash"], { reviewedStreams: 1, firstPass: 0, attempts: 2, firstPassAcceptance: 0, attemptsPerStream: 2 });
  assert.deepEqual(computeIntelligence({}).firstPassByStartingModel, {});
});

test("a launch-failure park counts under its cause; older parks without one stay launch failures", () => {
  const park = (cause) => repeatReason({ type: "blocker", payload: { code: "launch_failures", ...(cause ? { cause } : {}) } });
  assert.equal(park("no_changes"), "no_change");
  assert.equal(park("verification_failed"), "implementation_defect");
  assert.equal(park("push_failed"), "launch_or_provider");
  assert.equal(park(), "launch_or_provider");
});
