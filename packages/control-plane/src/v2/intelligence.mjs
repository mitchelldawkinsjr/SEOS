/**
 * P7 Engineering Intelligence: efficiency metrics computed only from recorded rows
 * (workstreams, attempts, events, usage observations), so every number is reproducible.
 * A metric without data is null ("unknown"), never 0. Estimates stay labelled as estimates.
 */

const pct = (n, d) => (d > 0 ? n / d : null);

/** Why a workstream needed another run, from the event that ended the previous one. */
export function repeatReason(ev) {
  if (ev.type === "review_verdict") {
    const p = ev.payload || {};
    if (p.accepted) return null;
    return p.kind === "conflict" ? "integration" : "review_changes";
  }
  if (ev.type !== "blocker") return null;
  // A park after repeated failures names the last failure in `cause`; older events have none.
  const raw = String(ev.payload?.code || "");
  const code = raw === "launch_failures" ? String(ev.payload?.cause || raw) : raw;
  if (code === "verification_failed") return "implementation_defect";
  if (code === "verification_env") return "environment";
  if (code === "rate_limited" || code === "E09") return "allowance";
  if (code === "no_changes") return "no_change";
  if (code === "unresolved_conflicts") return "integration";
  if (code === "E_NO_RUNTIME_SCOPE" || code === "scope_gap") return "specification";
  if (code === "escalation_exhausted") return null; // a consequence of the defects already counted
  return "launch_or_provider";
}

export const REASON_LABELS = Object.freeze({
  review_changes: "Review requested changes",
  implementation_defect: "Failed repo checks (implementation defect)",
  integration: "Integration / merge conflict",
  environment: "Environment failure",
  allowance: "Allowance or rate limit",
  no_change: "Run produced no changes",
  specification: "Specification / scope gap",
  launch_or_provider: "Launch or provider failure",
});

/**
 * @param {{ workstreams: Array<{id,role,state}>, attempts: Array<{workstream_id}>,
 *   events: Array<{workstream_id,type,payload,sequence}>, usage: Array<object> }} rows
 */
export function computeIntelligence({ workstreams = [], attempts = [], events = [], usage = [], revertScanned = false, fixScanned = false, startingModels = {} }) {
  const impl = workstreams.filter((w) => String(w.role || "").toLowerCase() !== "reviewer");
  const implIds = new Set(impl.map((w) => w.id));
  const ordered = [...events].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));

  // Attempts: one row per claim (unique correlation id), so duplicate telemetry cannot inflate them.
  const attemptsBy = new Map();
  for (const a of attempts) if (implIds.has(a.workstream_id)) attemptsBy.set(a.workstream_id, (attemptsBy.get(a.workstream_id) || 0) + 1);
  const counts = [...attemptsBy.values()];

  // Reviews (merge-conflict re-runs are integration, not review outcomes).
  const reviews = new Map();
  for (const e of ordered) {
    if (e.type !== "review_verdict" || e.payload?.kind === "conflict" || !implIds.has(e.workstream_id)) continue;
    if (!reviews.has(e.workstream_id)) reviews.set(e.workstream_id, []);
    reviews.get(e.workstream_id).push(e.payload || {});
  }
  const reviewed = [...reviews.values()];
  const firstPass = reviewed.filter((v) => v[0]?.accepted === true).length;
  const accepted = impl.filter((w) => reviews.get(w.id)?.at(-1)?.accepted === true);

  // A/B: first-pass acceptance and attempts by the model a stream started on (its first launch).
  const byStartingModel = {};
  for (const [id, v] of reviews) {
    const label = startingModels[id];
    if (!label) continue;
    const m = (byStartingModel[label] ||= { reviewedStreams: 0, firstPass: 0, attempts: 0 });
    m.reviewedStreams += 1;
    if (v[0]?.accepted === true) m.firstPass += 1;
    m.attempts += attemptsBy.get(id) || 0;
  }
  for (const m of Object.values(byStartingModel)) {
    m.firstPassAcceptance = pct(m.firstPass, m.reviewedStreams);
    m.attemptsPerStream = m.reviewedStreams ? m.attempts / m.reviewedStreams : null;
  }

  // Repeated blockers: a blocking finding id raised again in a later rejected review of the same stream.
  let blocking = 0;
  let repeated = 0;
  let structured = 0;
  for (const v of reviewed) {
    const seen = new Set();
    for (const r of v) {
      if (r.structured) structured += 1;
      if (r.accepted !== false) continue;
      for (const f of r.findings || []) {
        if (!f?.id || f.blocking === false) continue;
        blocking += 1;
        if (seen.has(f.id)) repeated += 1;
        seen.add(f.id);
      }
    }
  }

  // Gate: did implementer runs pass deterministic checks before review?
  const gate = { passed: 0, failed: 0, env_failed: 0, not_configured: 0 };
  for (const e of ordered) if (e.type === "verification" && implIds.has(e.workstream_id) && e.payload?.status in gate) gate[e.payload.status] += 1;
  const gated = gate.passed + gate.failed + gate.env_failed;

  // Why streams needed more runs.
  const reasons = {};
  for (const e of ordered) {
    if (!implIds.has(e.workstream_id)) continue;
    const r = repeatReason(e);
    if (r) reasons[r] = (reasons[r] || 0) + 1;
  }
  const reasonTotal = Object.values(reasons).reduce((a, b) => a + b, 0);

  // P4: fix-up launches that continued the session which wrote the code.
  let eligible = 0;
  let resumed = 0;
  let escalations = 0;
  for (const e of ordered) {
    if (!implIds.has(e.workstream_id)) continue;
    if (e.type === "session" && e.payload?.eligible) {
      eligible += 1;
      if (e.payload.resumed) resumed += 1;
    }
    if (e.type === "escalation") escalations += 1;
  }

  // Outcome after merge: merged SEOS PRs later reverted on the base branch. Unknown until a worker
  // has scanned the base history at least once, and until something has merged.
  const mergedPrs = impl.filter((w) => w.state === "merged" && w.pr_ref);
  const reverted = new Set(ordered.filter((e) => e.type === "revert").map((e) => e.workstream_id));
  const revertedMerged = mergedPrs.filter((w) => reverted.has(w.id)).length;
  const fixedAfter = new Set(ordered.filter((e) => e.type === "post_merge_fix").map((e) => e.workstream_id));
  const fixedMerged = mergedPrs.filter((w) => fixedAfter.has(w.id)).length;

  // Cache: only observations that report both totals count; otherwise unknown.
  let input = 0;
  let cached = 0;
  let cacheObs = 0;
  let estMicros = 0;
  let estObs = 0;
  let tokensAll = 0;
  let tokensVerify = 0;
  for (const u of usage) {
    if (u.inputTotal != null && u.usageClass && u.usageClass !== "unknown") {
      const t = Number(u.inputTotal) + Number(u.output || 0);
      tokensAll += t;
      if (u.usageClass === "review" || u.usageClass === "verification") tokensVerify += t;
    }
    if (u.inputTotal != null && u.cacheRead != null && u.inputTotal > 0) {
      input += Number(u.inputTotal);
      cached += Number(u.cacheRead);
      cacheObs += 1;
    }
    if (u.estimatedChargeMicros != null) {
      estMicros += Number(u.estimatedChargeMicros);
      estObs += 1;
    }
  }

  return {
    schemaVersion: 1,
    implementerStreams: impl.length,
    acceptedStreams: accepted.length,
    firstPassAcceptance: pct(firstPass, reviewed.length),
    reviewedStreams: reviewed.length,
    firstPassByStartingModel: byStartingModel,
    attemptsPerStream: counts.length ? counts.reduce((a, b) => a + b, 0) / counts.length : null,
    repeatedBlockerRate: structured ? pct(repeated, blocking) : null, // needs structured findings with stable ids
    verification: { ...gate, compliance: pct(gate.passed, gated) },
    cacheHitRate: cacheObs ? pct(cached, input) : null,
    // Share of tokens spent proving work (review + verification-author streams) vs building it.
    verificationTokenShare: pct(tokensVerify, tokensAll),
    sessionReuse: pct(resumed, eligible), // unknown until a fix-up launch has run
    sessionReuseEligible: eligible,
    escalations,
    mergedPrs: mergedPrs.length,
    revertRate: revertScanned ? pct(revertedMerged, mergedPrs.length) : null,
    // Merged SEOS PRs whose files a fix commit touched within 14 days; unknown until scanned.
    postMergeFixRate: fixScanned ? pct(fixedMerged, mergedPrs.length) : null,
    repeatReasons: Object.entries(reasons)
      .sort((a, b) => b[1] - a[1])
      .map(([key, count]) => ({ key, label: REASON_LABELS[key] || key, count, share: pct(count, reasonTotal) })),
    // API-equivalent estimate from the rate card; never a subscription charge.
    acceptedPerHundredUsdApiEquivalent: estObs && estMicros > 0 ? accepted.length / (estMicros / 100_000_000) : null,
    estimatedApiEquivalentMicros: estObs ? estMicros : null,
    estimatedApiEquivalentMicrosPerApprovedStream: estObs && accepted.length ? estMicros / accepted.length : null,
  };
}
