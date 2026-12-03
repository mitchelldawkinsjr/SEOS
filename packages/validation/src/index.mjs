/**
 * Independent review helpers (A8). Merge/deploy always denied for agents.
 */
export function reviewAttempt({
  claimedSuccess,
  requiredTestsPassed,
  changedPaths = [],
  allowedScope = [],
  headSha,
  reviewedSha,
  agentRequestedMerge = false,
}) {
  const reasons = [];
  if (agentRequestedMerge) {
    reasons.push("E15: agent merge/push denied");
  }
  if (claimedSuccess && !requiredTestsPassed) {
    reasons.push("E14: success claim without required tests");
  }
  if (claimedSuccess && changedPaths.length === 0 && !allowedScope.includes("__allow_no_change__")) {
    reasons.push("E14: success with zero required changes");
  }
  if (headSha && reviewedSha && headSha !== reviewedSha) {
    reasons.push("E14: review SHA invalidated by new commit");
  }
  for (const path of changedPaths) {
    const ok = allowedScope.some((glob) => matchGlob(glob, path));
    if (!ok) reasons.push(`E16: path outside scope: ${path}`);
  }
  return {
    accepted: reasons.length === 0,
    reasons,
  };
}

function matchGlob(glob, path) {
  if (glob.endsWith("/**")) {
    const prefix = glob.slice(0, -3);
    return path === prefix || path.startsWith(prefix + "/");
  }
  if (glob.includes("*")) {
    const re = new RegExp("^" + glob.replace(/\./g, "\\.").replace(/\*/g, ".*") + "$");
    return re.test(path);
  }
  return path === glob;
}
