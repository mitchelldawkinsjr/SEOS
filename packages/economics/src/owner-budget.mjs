import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PATH = join(
  HERE,
  "../../../docs/specs/seos-v2/fixtures/owner-budget-policy.json"
);

export function loadOwnerBudgetPolicy(path = DEFAULT_PATH) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function summarizeOwnerBudget(policy = loadOwnerBudgetPolicy()) {
  return {
    schemaVersion: policy.schemaVersion,
    title: policy.title || null,
    monthlyMinUsd: policy.totals?.monthlyMinUsd ?? policy.monthlyRangeUsd?.min ?? null,
    monthlyMaxUsd: policy.totals?.monthlyMaxUsd ?? policy.monthlyRangeUsd?.max ?? null,
    fixedFloorUsd: policy.totals?.fixedFloorUsd ?? null,
    optionalBedrockMaxUsd: policy.totals?.optionalBedrockMaxUsd ?? 0,
    optionalMeteredReserveMaxUsd: policy.totals?.optionalMeteredReserveMaxUsd ?? 0,
    bedrockEnabled: Boolean(policy.enforcement?.bedrockEnabled),
    meteredReserveEnabled: Boolean(policy.enforcement?.meteredReserveEnabled),
    e37InitialPilotSliceUsd: policy.enforcement?.e37InitialPilotSliceUsd ?? null,
    autoEnablePaidRoutes: Boolean(policy.enforcement?.autoEnablePaidRoutes),
  };
}

/**
 * Fail-closed admission for optional paid providers against owner matrix.
 * Subscriptions (OpenCode Go / Claude Pro / ChatGPT Plus) are not metered here.
 */
export function admitPaidSpend(input, policy = loadOwnerBudgetPolicy()) {
  const provider = String(input.provider || "").toLowerCase();
  const amountUsd = Number(input.amountUsd || 0);
  const summary = summarizeOwnerBudget(policy);

  if (amountUsd < 0 || Number.isNaN(amountUsd)) {
    return { ok: false, code: "invalid_amount", reason: "amountUsd must be >= 0" };
  }

  const isBedrock =
    provider.includes("bedrock") ||
    provider.includes("ergo") ||
    provider === "amazon bedrock";
  const isMeteredReserve =
    provider.includes("metered") || provider.includes("overflow") || provider === "api reserve";

  if (isBedrock) {
    if (!summary.bedrockEnabled) {
      return {
        ok: false,
        code: "bedrock_disabled",
        reason: "Bedrock/Ergo optional subcap not enabled (AWS access + explicit enable)",
      };
    }
    const remaining = input.bedrockRemainingUsd ?? summary.optionalBedrockMaxUsd;
    if (amountUsd > remaining) {
      return {
        ok: false,
        code: "bedrock_cap",
        reason: `Bedrock request $${amountUsd} exceeds remaining $${remaining}`,
      };
    }
    const pilot = summary.e37InitialPilotSliceUsd;
    if (pilot != null && input.pilotSlice === true && amountUsd > pilot) {
      return {
        ok: false,
        code: "e37_slice_cap",
        reason: `E37 pilot slice capped at $${pilot}`,
      };
    }
    return { ok: true, code: "bedrock_ok", remainingAfterUsd: remaining - amountUsd };
  }

  if (isMeteredReserve) {
    if (!summary.meteredReserveEnabled) {
      return {
        ok: false,
        code: "metered_reserve_disabled",
        reason: "Metered API reserve not enabled",
      };
    }
    const remaining = input.meteredRemainingUsd ?? summary.optionalMeteredReserveMaxUsd;
    if (amountUsd > remaining) {
      return {
        ok: false,
        code: "metered_cap",
        reason: `Metered request $${amountUsd} exceeds remaining $${remaining}`,
      };
    }
    return { ok: true, code: "metered_ok", remainingAfterUsd: remaining - amountUsd };
  }

  return {
    ok: false,
    code: "unknown_paid_provider",
    reason: `Provider ${input.provider} is not an optional paid route in owner matrix`,
  };
}

export function resolveRoleRoute(role, policy = loadOwnerBudgetPolicy()) {
  const hit = (policy.agentRouting || []).find(
    (r) => r.role.toLowerCase() === String(role || "").toLowerCase()
  );
  if (!hit) return null;
  return {
    role: hit.role,
    preferredModel: hit.preferredModel,
    provider: hit.provider,
  };
}
