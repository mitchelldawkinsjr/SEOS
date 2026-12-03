import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateUsageFixtureCase, normalizeUsageCase } from "./normalize.mjs";
export {
  loadCapabilityRegistry,
  isRouteEnabled,
  listEnabledRoutes,
  findRouteForModel,
  admitModelId,
  summarizeProviderGates,
} from "./capability-registry.mjs";
export {
  loadOwnerBudgetPolicy,
  summarizeOwnerBudget,
  admitPaidSpend,
  resolveRoleRoute,
} from "./owner-budget.mjs";

export { evaluateUsageFixtureCase, normalizeUsageCase };
export {
  API_EQUIVALENT_RATES,
  matchRateCard,
  estimateApiEquivalentMicros,
} from "./rate-card.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROUTE_CASES = join(HERE, "../../../docs/specs/seos-v2/fixtures/route-cases.json");
const USAGE_CASES = join(HERE, "../../../docs/specs/seos-v2/fixtures/usage-cases.json");

/** Cache-aware admission helpers (C2/A6). Illustrative; not live billing. */
export function evaluateRouteCase(input) {
  if (input.state === "waiting_dependency" || input.expected === "zero_inference") {
    return { decision: "zero_inference", reason: "parked — warming forbidden" };
  }
  if (input.quotaConfidence === "unknown" && input.paidAllowed === false) {
    return { decision: "park", reason: "unknown quota without paid fallback" };
  }
  if (input.currentRoleAllowed === false) {
    return { decision: "reject_current", reason: "role/risk gate" };
  }
  if (input.sessionCompatible === false && input.newPlanApproved === false) {
    return { decision: "block_pending_approval", reason: "contract change" };
  }
  if (
    input.coldWorstCaseUsd != null &&
    input.remainingUsd != null &&
    input.coldWorstCaseUsd > input.remainingUsd
  ) {
    return { decision: "deny_metered", reason: "cold reserve exceeds remaining" };
  }
  if (input.events) {
    const unique = new Set(input.events);
    return { decision: "dedupe_wakes", expectedLogicalWakes: unique.size };
  }
  const current = input.currentExpectedUsd;
  const cold = input.coldAlternativeExpectedUsd;
  if (current != null && cold != null) {
    const savings = (current - cold) / current;
    if (savings >= 0.2 && current - cold >= 0.1) {
      return {
        decision: "eligible_switch_after_checkpoint",
        reason: "savings thresholds met",
      };
    }
    return { decision: "retain_current", reason: "savings below hysteresis" };
  }
  return { decision: "noop", reason: "insufficient signals" };
}

export function loadRouteCases() {
  return JSON.parse(readFileSync(ROUTE_CASES, "utf8")).cases;
}

export function loadUsageCases() {
  return JSON.parse(readFileSync(USAGE_CASES, "utf8")).cases;
}
