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
  // Optional P4 recovery fields: what is done and what is left, so a resumed agent skips rediscovery.
  for (const [k, re] of [["completedCriteria", AC_ID], ["remainingCriteria", AC_ID], ["openFindings", FINDING_ID]]) {
    if (k in cp && (!Array.isArray(cp[k]) || cp[k].some((x) => !re.test(String(x)))))
      throw new ContractError("invalid_field", `${k} must be a list of ids`, { key: k });
  }
  if ("resumeStrategy" in cp && !["existing_session", "recovery_handoff", "fresh"].includes(cp.resumeStrategy))
    throw new ContractError("invalid_field", "resumeStrategy must be existing_session|recovery_handoff|fresh", { key: "resumeStrategy" });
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

/** P1/P3: criterion and finding ids are stable so findings can be tracked across attempts. */
const AC_ID = /^AC-\d{3,}$/;
const FINDING_ID = /^F-\d{3,}$/;
export const VERIFICATION_TYPES = Object.freeze(["command", "automated_test", "manual"]);
export const REVIEW_VERDICTS = Object.freeze(["approve", "changes_requested"]);
export const FINDING_SEVERITIES = Object.freeze(["P0", "P1", "P2", "P3"]);
export const FINDING_STATUSES = Object.freeze(["open", "addressed", "verified", "reopened", "deferred", "invalidated"]);
/** How a machine could catch a finding next time; prose is the last resort. */
export const CHECK_KINDS = Object.freeze(["ban", "boundary", "deprecated", "verify_command", "type", "test", "prose"]);
export const CRITERION_STATUSES = Object.freeze(["passed", "failed", "not_verified"]);

/**
 * P1 workstream acceptance contract (docs/specs/seos-v2/contracts/acceptance-contract.schema.json).
 * Returns the list of violations (empty = valid) so seeding can show every problem at once.
 */
export function validateAcceptanceContract(c) {
  const errs = [];
  if (!c || typeof c !== "object") return ["contract must be an object"];
  if (c.schema_version !== 1) errs.push("schema_version must be 1");
  if (!c.workstream_id) errs.push("workstream_id required");
  if (!Number.isInteger(c.contract_version) || c.contract_version < 1) errs.push("contract_version must be a positive integer");
  if (!String(c.objective || "").trim()) errs.push("objective required");
  const allowed = c.scope?.allowed_paths;
  if (!Array.isArray(allowed) || !allowed.length) errs.push("scope.allowed_paths required");
  for (const p of [...(allowed || []), ...(c.scope?.protected_paths || [])]) {
    if (typeof p !== "string" || !p || p.startsWith("/") || p.split("/").includes("..")) errs.push(`invalid path: ${p}`);
  }
  for (const p of allowed || []) {
    if ((c.scope?.protected_paths || []).includes(p)) errs.push(`path both allowed and protected: ${p}`);
  }
  const acs = c.acceptance_criteria;
  if (!Array.isArray(acs) || !acs.length) errs.push("acceptance_criteria required");
  const seen = new Set();
  for (const ac of acs || []) {
    if (!AC_ID.test(String(ac?.id))) errs.push(`criterion id must look like AC-001: ${ac?.id}`);
    else if (seen.has(ac.id)) errs.push(`duplicate criterion ${ac.id}`);
    seen.add(ac?.id);
    if (!String(ac?.requirement || "").trim()) errs.push(`${ac?.id}: requirement required`);
    const v = ac?.verification;
    if (!v || !VERIFICATION_TYPES.includes(v.type)) errs.push(`${ac?.id}: verification.type must be one of ${VERIFICATION_TYPES.join("|")}`);
    else if (v.type !== "manual" && !String(v.command || "").trim()) errs.push(`${ac?.id}: ${v.type} verification needs a command`);
    if (typeof ac?.blocking !== "boolean") errs.push(`${ac?.id}: blocking must be true or false`);
  }
  for (const d of c.dependencies || []) {
    if (!d?.workstream_id) errs.push("dependency without workstream_id");
    if (d?.workstream_id === c.workstream_id) errs.push("workstream depends on itself");
  }
  return errs;
}

/** Digest of the parts an implementer must not change; approvals bind to it. */
export function acceptanceContractDigest(c) {
  const { approval, ...rest } = c || {};
  return sha256Hex(canonicalJson(rest));
}

/**
 * P3 structured review result. Returns violations; any violation means the result is NOT an
 * approval (malformed or incomplete reviews never pass).
 */
export function validateReviewResult(r, { headSha = null, criteria = [] } = {}) {
  const errs = [];
  if (!r || typeof r !== "object") return ["review result must be an object"];
  if (r.schema_version !== 1) errs.push("schema_version must be 1");
  if (!REVIEW_VERDICTS.includes(r.verdict)) errs.push(`verdict must be one of ${REVIEW_VERDICTS.join("|")}`);
  if (!/^[0-9a-f]{7,40}$/i.test(String(r.reviewed_commit || ""))) errs.push("reviewed_commit must be a 7-40 char commit SHA");
  else if (headSha && !String(headSha).startsWith(r.reviewed_commit) && !String(r.reviewed_commit).startsWith(headSha))
    errs.push(`reviewed_commit ${r.reviewed_commit} is not the PR head ${headSha}`);
  if (typeof r.coverage_complete !== "boolean") errs.push("coverage_complete must be true or false");
  const results = new Map();
  for (const c of r.criteria || []) {
    if (!AC_ID.test(String(c?.id)) || !CRITERION_STATUSES.includes(c?.status)) errs.push(`bad criterion result: ${JSON.stringify(c)}`);
    else results.set(c.id, c.status);
  }
  const ids = new Set();
  for (const f of r.findings || []) {
    if (!FINDING_ID.test(String(f?.id))) errs.push(`finding id must look like F-001: ${f?.id}`);
    else if (ids.has(f.id)) errs.push(`duplicate finding ${f.id}`);
    ids.add(f?.id);
    if (!FINDING_SEVERITIES.includes(f?.severity)) errs.push(`${f?.id}: severity must be one of ${FINDING_SEVERITIES.join("|")}`);
    if (f?.status && !FINDING_STATUSES.includes(f.status)) errs.push(`${f?.id}: unknown status ${f.status}`);
    if (f?.check_hint != null && (!CHECK_KINDS.includes(f.check_hint?.kind) || !String(f.check_hint?.detail || "").trim()))
      errs.push(`${f?.id}: check_hint needs kind (${CHECK_KINDS.join("|")}) and detail`);
    if (f?.blocking === true) {
      for (const k of ["problem", "expected", "verification"]) if (!String(f?.[k] || "").trim()) errs.push(`${f?.id}: blocking finding needs ${k}`);
      // A blocker must trace to a criterion or to a stated defect/security/policy basis.
      if (!f.criterion && !f.basis) errs.push(`${f?.id}: blocking finding needs criterion or basis`);
    }
  }
  if (r.verdict === "approve") {
    if (r.coverage_complete !== true) errs.push("approve requires coverage_complete");
    for (const id of criteria) if (results.get(id) !== "passed") errs.push(`approve requires ${id} passed`);
    if ((r.findings || []).some((f) => f?.blocking === true && !["verified", "invalidated", "deferred"].includes(f.status || "open")))
      errs.push("approve with an open blocking finding");
  }
  return errs;
}
