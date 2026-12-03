/**
 * Compaction policy helpers (E31). Native compaction preferred; failure parks.
 */
export function evaluateCompaction({
  usableFraction,
  softFraction = 0.7,
  hardFraction = 0.85,
  nativeSupported = true,
  checkpointOk = true,
}) {
  if (usableFraction < softFraction) {
    return { action: "none", reason: "below soft threshold" };
  }
  if (!checkpointOk) {
    return { action: "park", reason: "checkpoint required before compact", code: "E31" };
  }
  if (usableFraction >= hardFraction) {
    if (!nativeSupported) {
      return {
        action: "cold_handoff",
        reason: "hard threshold without native compaction",
        code: "E31",
      };
    }
    return { action: "compact", reason: "hard threshold", code: "E31", includeCharge: true };
  }
  return {
    action: nativeSupported ? "soft_checkpoint" : "observe",
    reason: "soft threshold",
    code: "E31",
  };
}

export function restoreAfterCompaction({
  acceptance,
  evidence,
  ackCursor,
  unackedEventIds,
}) {
  if (!acceptance || !Array.isArray(evidence)) {
    return { ok: false, action: "park", code: "E31" };
  }
  return {
    ok: true,
    acceptance,
    evidence,
    ackCursor: ackCursor ?? 0,
    unackedEventIds: unackedEventIds || [],
  };
}
