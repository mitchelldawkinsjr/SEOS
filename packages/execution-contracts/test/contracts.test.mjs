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
