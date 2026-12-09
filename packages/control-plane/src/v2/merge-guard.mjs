// Shared gate for both immediate and periodic automated merges.
// GitHub's merge endpoint must also receive the SHA to close the check/use race.
export function approvedMergeHead(store, ws, pr) {
  const current = store.getWorkstream(ws.id);
  if (!current || (current.state || current.status) !== "awaiting_merge" || current.prRef !== ws.prRef) {
    return { ok: false, reason: "workstream_changed" };
  }
  const verdict = store.latestReviewVerdict?.(ws.id);
  if (verdict?.accepted !== true || !/^[a-f0-9]{40}$/i.test(verdict.headSha || "")) {
    return { ok: false, reason: "missing_exact_approval" };
  }
  if (verdict.prRef && verdict.prRef !== ws.prRef) return { ok: false, reason: "approval_pr_mismatch" };
  if (verdict.structured && (verdict.structured.reviewedCommit !== verdict.headSha || verdict.structured.coverageComplete !== true)) {
    return { ok: false, reason: "invalid_structured_approval" };
  }
  if (!pr?.ok || pr.state !== "open" || pr.merged || pr.headSha !== verdict.headSha) {
    return { ok: false, reason: "stale_or_unknown_head" };
  }
  return { ok: true, sha: verdict.headSha };
}

export function mergePrNumber(prRef, repo) {
  const m = /^(?:https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)|([^/#\s]+\/[^/#\s]+)#(\d+))$/.exec(String(prRef || ""));
  if (!m || (m[1] || m[3]).toLowerCase() !== String(repo || "").toLowerCase()) return null;
  const number = Number(m[2] || m[4]);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}
