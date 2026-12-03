import { evaluateRouteCase } from "@seos/economics";

/**
 * Session affinity + safety-over-cache helpers (E26/E27/E34).
 */
export function chooseSessionRoute({
  currentWarm = false,
  currentExpectedUsd,
  coldAlternativeExpectedUsd,
  currentRoleAllowed = true,
  sessionCompatible = true,
  newPlanApproved = true,
  quotaConfidence = "reported",
  paidAllowed = false,
}) {
  if (!currentRoleAllowed) {
    return {
      decision: "reject_current",
      reason: "policy/security/scope invalidates warm route",
      code: "E27",
    };
  }
  if (!sessionCompatible && !newPlanApproved) {
    return {
      decision: "block_pending_approval",
      reason: "contract/plan change requires approval",
      code: "E22",
    };
  }
  if (!sessionCompatible) {
    return {
      decision: "cold_handoff",
      reason: "session incompatible — cold start from checkpoint",
      code: "E34",
      forecast: "cold_probable",
    };
  }

  const routed = evaluateRouteCase({
    currentExpectedUsd,
    coldAlternativeExpectedUsd,
    currentWarm,
    currentRoleAllowed,
    quotaConfidence,
    paidAllowed,
  });

  if (routed.decision === "retain_current" || routed.decision === "eligible_switch_after_checkpoint") {
    return {
      ...routed,
      code: routed.decision === "retain_current" ? "E26" : "E26",
      forecast:
        routed.decision === "retain_current" ? "warm_probable" : "cold_probable",
      note: "warm is forecast, not guarantee",
    };
  }
  return { ...routed, forecast: "unknown" };
}

export function assertOrgIsolation(manifestA, manifestB) {
  if (manifestA.orgId === manifestB.orgId) {
    return { ok: true, sharedOrg: true };
  }
  // Identical bytes across orgs must not share retrieval keys
  const sameBytes =
    manifestA.manifestDigest === manifestB.manifestDigest &&
    manifestA.orgId !== manifestB.orgId;
  return {
    ok: true,
    crossTenantBlocked: true,
    identicalBytes: sameBytes,
    retrievalKey: `${manifestA.orgId}:${manifestA.manifestDigest}`,
    otherKey: `${manifestB.orgId}:${manifestB.manifestDigest}`,
    code: "E38",
  };
}
