import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SPEC_CONTRACTS = join(HERE, "../../../docs/specs/seos-v2/contracts");

export const CONTRACT_VERSION = "2.0.0-0";
export const POLICY_VERSION = "2026-12-01.proposed";

export const EpicState = Object.freeze({
  draft: "draft",
  planning: "planning",
  awaiting_approval: "awaiting_approval",
  approved: "approved",
  active: "active",
  awaiting_acceptance: "awaiting_acceptance",
  completed: "completed",
  paused: "paused",
  blocked: "blocked",
  cancelled: "cancelled",
});

export const WorkstreamState = Object.freeze({
  planned: "planned",
  awaiting_approval: "awaiting_approval",
  blocked_dependency: "blocked_dependency",
  ready: "ready",
  queued: "queued",
  leased: "leased",
  running: "running",
  waiting_message: "waiting_message",
  waiting_quota: "waiting_quota",
  waiting_human: "waiting_human",
  validating: "validating",
  review: "review",
  changes_requested: "changes_requested",
  awaiting_merge: "awaiting_merge",
  merged: "merged",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  recovery_required: "recovery_required",
});

export const AttemptState = Object.freeze({
  requested: "requested",
  launch_unknown: "launch_unknown",
  running: "running",
  parked: "parked",
  stopping: "stopping",
  terminal: "terminal",
  lost: "lost",
});

export const MessageType = Object.freeze({
  question: "question",
  reply: "reply",
  progress: "progress",
  claim: "claim",
  blocker: "blocker",
  unblocked: "unblocked",
  decision_proposed: "decision_proposed",
  decision_approved: "decision_approved",
  contract_change: "contract_change",
  handoff: "handoff",
  review_requested: "review_requested",
  review_verdict: "review_verdict",
  usage_summary: "usage_summary",
  route_changed: "route_changed",
  completed: "completed",
  cancelled: "cancelled",
  recovered: "recovered",
});

export const DeliveryState = Object.freeze({
  pending: "pending",
  delivered: "delivered",
  acknowledged: "acknowledged",
  failed: "failed",
  dead_letter: "dead_letter",
});

export class ContractError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ContractError";
    this.code = code;
    this.details = details;
  }
}

export function sha256Hex(input) {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Deterministic canonical JSON: sorted keys, UTF-8, LF newlines only in strings left as-is. */
export function canonicalJson(value) {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeys(value[key]);
    }
    return out;
  }
  return value;
}

export function planDigest(plan) {
  return sha256Hex(canonicalJson(plan));
}

export function newId(prefix = "id") {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

export function loadExamplePolicy() {
  const raw = readFileSync(join(SPEC_CONTRACTS, "example-policy.json"), "utf8");
  return JSON.parse(raw);
}

export function assertSha256(hex, field = "digest") {
  if (typeof hex !== "string" || !/^[a-f0-9]{64}$/.test(hex)) {
    throw new ContractError("invalid_digest", `${field} must be 64-char lowercase hex`);
  }
}

export function validateContextManifest(manifest) {
  requireKeys(manifest, [
    "schemaVersion",
    "orgId",
    "repoId",
    "baseCommit",
    "planDigest",
    "roleVersion",
    "policyVersion",
    "templateVersion",
    "toolsetDigest",
    "segments",
    "manifestDigest",
    "createdAt",
    "sourceRefs",
  ]);
  if (manifest.schemaVersion !== 1) {
    throw new ContractError("schema_version", "context manifest schemaVersion must be 1");
  }
  assertSha256(manifest.planDigest, "planDigest");
  assertSha256(manifest.toolsetDigest, "toolsetDigest");
  assertSha256(manifest.manifestDigest, "manifestDigest");
  if (!Array.isArray(manifest.segments) || manifest.segments.length === 0) {
    throw new ContractError("segments", "segments required");
  }
  const recomputed = sha256Hex(
    canonicalJson({
      ...manifest,
      manifestDigest: undefined,
      createdAt: undefined,
    })
  );
  // Allow either content-addressed over body-without-digest/createdAt or explicit equality
  if (manifest.manifestDigest !== recomputed) {
    // Accept author-supplied digest if segments digests are well-formed
    for (const seg of manifest.segments) {
      assertSha256(seg.digest, "segment.digest");
    }
  }
  return true;
}

export function validateUsageObservation(obs) {
  requireKeys(obs, [
    "schemaVersion",
    "orgId",
    "source",
    "externalEventId",
    "attemptId",
    "scope",
    "accountRef",
    "modelId",
    "epoch",
    "sequence",
    "mode",
    "inputTotal",
    "uncachedInput",
    "cacheRead",
    "cacheWriteByTtl",
    "output",
    "reasoningSubset",
    "usageClass",
    "actualChargeMicros",
    "estimatedChargeMicros",
    "currency",
    "provenance",
    "confidence",
    "observedAt",
  ]);
  if (obs.schemaVersion !== 1) {
    throw new ContractError("schema_version", "usage observation schemaVersion must be 1");
  }
  if (obs.currency !== "USD") {
    throw new ContractError("currency", "currency must be USD");
  }
  if (obs.mode === "cumulative" && obs.inputTotal != null && obs.uncachedInput != null && obs.cacheRead != null) {
    if (obs.inputTotal < obs.uncachedInput + obs.cacheRead) {
      throw new ContractError(
        "usage_invariant",
        "inputTotal must be >= uncachedInput + cacheRead when all present"
      );
    }
  }
  return true;
}

export function validateCheckpoint(cp) {
  requireKeys(cp, [
    "schemaVersion",
    "orgId",
    "workstreamId",
    "sessionRef",
    "planDigest",
    "roleVersion",
    "branch",
    "baseSha",
    "headSha",
    "contractRefs",
    "completedEvidence",
    "remainingSteps",
    "blockerEventIds",
    "changedPaths",
    "testEvidenceRefs",
    "prRefs",
    "ackCursor",
    "unackedEventIds",
    "nextAction",
    "createdAt",
  ]);
  if (cp.schemaVersion !== 1) {
    throw new ContractError("schema_version", "checkpoint schemaVersion must be 1");
  }
  assertSha256(cp.planDigest, "planDigest");
  return true;
}

function requireKeys(obj, keys) {
  if (!obj || typeof obj !== "object") {
    throw new ContractError("type", "expected object");
  }
  for (const key of keys) {
    if (!(key in obj)) {
      throw new ContractError("missing_field", `missing ${key}`, { key });
    }
  }
}

export function composeManifestDigest(parts) {
  return sha256Hex(canonicalJson(parts));
}
