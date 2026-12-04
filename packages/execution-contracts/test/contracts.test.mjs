import { test } from "node:test";
import assert from "node:assert/strict";
import {
  planDigest,
  validateUsageObservation,
  validateCheckpoint,
  validateContextManifest,
  sha256Hex,
  canonicalJson,
  loadExamplePolicy,
  ContractError,
} from "../src/index.mjs";

test("planDigest is stable under key reorder", () => {
  const a = planDigest({ workstreams: [{ id: "A" }, { id: "B" }], objective: "x" });
  const b = planDigest({ objective: "x", workstreams: [{ id: "A" }, { id: "B" }] });
  assert.equal(a, b);
  assert.match(a, /^[a-f0-9]{64}$/);
});

test("example policy loads and defaults are safe", () => {
  const policy = loadExamplePolicy();
  assert.equal(policy.autoMerge, false);
  assert.equal(policy.meteredEnabled, false);
  assert.equal(policy.context.warming.enabled, false);
  assert.equal(policy.requirePlanApproval, true);
});

test("usage observation rejects broken cumulative invariant", () => {
  const base = {
    schemaVersion: 1,
    orgId: "org",
    source: "mock",
    externalEventId: "e1",
    attemptId: "a1",
    scope: "turn",
    accountRef: "acct",
    modelId: "m",
    epoch: "e",
    sequence: 1,
    mode: "cumulative",
    inputTotal: 10,
    uncachedInput: 8,
    cacheRead: 5,
    cacheWriteByTtl: null,
    output: 1,
    reasoningSubset: null,
    usageClass: "work",
    actualChargeMicros: null,
    estimatedChargeMicros: 100,
    currency: "USD",
    provenance: "fixture",
    confidence: "estimated",
    observedAt: "2026-12-01T00:00:00Z",
  };
  assert.throws(() => validateUsageObservation(base), ContractError);
  assert.equal(validateUsageObservation({ ...base, inputTotal: 13 }), true);
});

test("checkpoint and manifest require digests", () => {
  const digest = sha256Hex("x");
  assert.throws(
    () =>
      validateCheckpoint({
        schemaVersion: 1,
        orgId: "o",
        workstreamId: "w",
        sessionRef: "s",
        planDigest: "bad",
        roleVersion: "r1",
        branch: "b",
        baseSha: "sha",
        headSha: "sha",
        contractRefs: [],
        completedEvidence: [],
        remainingSteps: [],
        blockerEventIds: [],
        changedPaths: [],
        testEvidenceRefs: [],
        prRefs: [],
        ackCursor: 0,
        unackedEventIds: [],
        nextAction: "continue",
        createdAt: "2026-12-01T00:00:00Z",
      }),
    ContractError
  );

  const body = {
    schemaVersion: 1,
    orgId: "o",
    repoId: "r",
    baseCommit: "abc",
    planDigest: digest,
    roleVersion: "role@1",
    policyVersion: "p1",
    templateVersion: "t1",
    toolsetDigest: digest,
    segments: [
      {
        kind: "S0",
        visibility: "stable",
        contentRef: "blob:1",
        digest,
        byteSize: 1,
        tokenEstimate: 1,
        tokenizerId: null,
      },
    ],
    sourceRefs: [],
    createdAt: "2026-12-01T00:00:00Z",
  };
  const manifestDigest = sha256Hex(
    canonicalJson({ ...body, manifestDigest: undefined, createdAt: undefined })
  );
  assert.equal(
    validateContextManifest({ ...body, manifestDigest }),
    true
  );
});

import { validateAcceptanceContract, acceptanceContractDigest } from "../src/index.mjs";

test("acceptance contract: valid example passes; gaps are all reported", () => {
  const c = {
    schema_version: 1,
    workstream_id: "WS-BP",
    contract_version: 3,
    objective: "Implement the assigned capability",
    scope: { allowed_paths: ["src/features/example/**", "tests/example/**"], protected_paths: ["infrastructure/**"], non_goals: ["Redesign shared infrastructure"] },
    dependencies: [{ workstream_id: "WS-BO", required_state: "accepted" }],
    acceptance_criteria: [{ id: "AC-001", requirement: "Expected functional behavior", verification: { type: "automated_test", command: "npm run test:example" }, evidence_required: true, blocking: true }],
    execution_policy: { session_affinity: "preferred", independent_review: "required", mandatory_gates: true, recovery_policy: "standard" },
  };
  assert.deepEqual(validateAcceptanceContract(c), []);
  const bad = validateAcceptanceContract({
    ...c,
    scope: { allowed_paths: ["../etc/**"], protected_paths: [] },
    dependencies: [{ workstream_id: "WS-BP" }],
    acceptance_criteria: [{ id: "AC-1", requirement: "", verification: { type: "automated_test" } }],
  });
  for (const m of [/invalid path/, /depends on itself/, /AC-001/, /requirement required/, /needs a command/, /blocking/]) {
    assert.ok(bad.some((e) => m.test(e)), `expected ${m}: ${bad.join(" | ")}`);
  }
  assert.equal(acceptanceContractDigest(c), acceptanceContractDigest({ ...c, approval: { plan_digest: "x" } }), "approval block is not part of the digest");
  assert.notEqual(acceptanceContractDigest(c), acceptanceContractDigest({ ...c, objective: "something else" }));
});

test("checkpoint P4 recovery fields: what is done and left, by id", () => {
  const cp = {
    schemaVersion: 1, orgId: "o", workstreamId: "WS-BP", sessionRef: "session-reference", planDigest: sha256Hex("p"),
    roleVersion: "r1", branch: "feat/ws-bp", baseSha: "a", headSha: "abc123", contractRefs: [], completedEvidence: [],
    remainingSteps: [], blockerEventIds: [], changedPaths: [], testEvidenceRefs: [], prRefs: [], ackCursor: 0,
    unackedEventIds: [], nextAction: "resume", createdAt: "2026-12-03T00:00:00Z",
    attemptId: "ATT-001", provider: "opencode-go", model: "glm-5.3", contractVersion: 3,
    completedCriteria: ["AC-002", "AC-003"], remainingCriteria: ["AC-001"], openFindings: ["F-001"],
    contextManifestId: "CTX-004", resumeStrategy: "existing_session",
  };
  assert.equal(validateCheckpoint(cp), true);
  assert.throws(() => validateCheckpoint({ ...cp, openFindings: ["oops"] }), ContractError);
  assert.throws(() => validateCheckpoint({ ...cp, resumeStrategy: "guess" }), ContractError);
});
