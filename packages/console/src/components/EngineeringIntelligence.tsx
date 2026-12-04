import { useState } from "react";
import { api, type EngineeringIntelligence as Metrics, type LearningState } from "../api/client";
import { useResource } from "../hooks/useResource";
import { DataState } from "./DataState";

/** Unknown is shown as unknown: a missing metric is never rendered as 0. */
const pct = (v: number | null, digits = 0) => (v == null ? "unknown" : `${(v * 100).toFixed(digits)}%`);
const num = (v: number | null, digits = 1) => (v == null ? "unknown" : v.toFixed(digits));

/**
 * Engineering Intelligence (P7). Every number is computed by the control plane from recorded
 * attempts, review verdicts, verification events and usage observations (GET /v1/intelligence).
 */
export function EngineeringIntelligence() {
  const res = useResource(() => api.getIntelligence(), []);
  return (
    <section className="panel" aria-labelledby="intel-title">
      <div className="section-head">
        <h2 id="intel-title">Engineering intelligence</h2>
        <p>
          Accepted work, not activity. Computed from recorded events; “unknown” means not instrumented or
          no data yet. API-equivalent figures are estimates, not subscription charges.
        </p>
      </div>
      <DataState state={res.state} onRetry={res.reload}>
        {(m: Metrics) => (
          <>
            <dl className="metric-strip cols-4" aria-label="Outcome after merge">
              <div>
                <dt>Revert rate</dt>
                <dd className="mono">{pct(m.revertRate ?? null, 1)}</dd>
                <dd className="muted">merged SEOS PRs later reverted · {m.mergedPrs ?? 0} merged</dd>
              </div>
              <div>
                <dt>Verification token share</dt>
                <dd className="mono">{pct(m.verificationTokenShare ?? null)}</dd>
                <dd className="muted">review + tests-first streams ÷ all tokens</dd>
              </div>
              <div>
                <dt>Post-merge fix rate</dt>
                <dd className="mono">{pct(m.postMergeFixRate ?? null)}</dd>
                <dd className="muted">a fix touched its files within 14 days</dd>
              </div>
            </dl>
            <dl className="metric-strip cols-4" aria-label="Efficiency metrics">
              <div>
                <dt>First-pass acceptance</dt>
                <dd className="mono">{pct(m.firstPassAcceptance)}</dd>
                <dd className="muted">target ≥ 80% · {m.reviewedStreams} reviewed</dd>
              </div>
              <div>
                <dt>Attempts / workstream</dt>
                <dd className="mono">{num(m.attemptsPerStream)}</dd>
                <dd className="muted">target ≤ 1.5 · {m.escalations ?? 0} escalations</dd>
              </div>
              <div>
                <dt>Session reuse</dt>
                <dd className="mono">{pct(m.sessionReuse)}</dd>
                <dd className="muted">fix-ups resuming their session · {m.sessionReuseEligible ?? 0} eligible</dd>
              </div>
              <div>
                <dt>Cache hit rate</dt>
                <dd className="mono">{pct(m.cacheHitRate, 1)}</dd>
                <dd className="muted">provider-reported only</dd>
              </div>
            </dl>
            <dl className="metric-strip cols-4" aria-label="Quality and gates">
              <div>
                <dt>Accepted streams</dt>
                <dd className="mono">
                  {m.acceptedStreams} / {m.implementerStreams}
                </dd>
              </div>
              <div>
                <dt>Gate compliance</dt>
                <dd className="mono">{pct(m.verification.compliance)}</dd>
                <dd className="muted">
                  {m.verification.passed} passed · {m.verification.failed} failed · {m.verification.env_failed} env ·{" "}
                  {m.verification.not_configured} no profile
                </dd>
              </div>
              <div>
                <dt>Repeated blockers</dt>
                <dd className="mono">{pct(m.repeatedBlockerRate)}</dd>
                <dd className="muted">target ≤ 5% · structured reviews only</dd>
              </div>
              <div>
                <dt>Accepted per $100 API-eq</dt>
                <dd className="mono">{num(m.acceptedPerHundredUsdApiEquivalent, 2)}</dd>
                <dd className="muted">estimate</dd>
              </div>
            </dl>
            <h3>Reasons for repeated implementation</h3>
            {m.repeatReasons.length === 0 ? (
              <p className="muted">No repeated runs recorded.</p>
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Reason</th>
                    <th scope="col">Runs</th>
                    <th scope="col">Share</th>
                  </tr>
                </thead>
                <tbody>
                  {m.repeatReasons.map((r) => (
                    <tr key={r.key}>
                      <td>{r.label}</td>
                      <td className="mono">{r.count}</td>
                      <td className="mono">{pct(r.share)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </DataState>
      <Learning />
    </section>
  );
}

/** P8: proposals derived from recorded repeat reasons; only the owner's approval puts a rule in prompts. */
function Learning() {
  const res = useResource(() => api.getLearning(), []);
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
      res.reload();
    }
  };
  return (
    <>
      <h3>Proposed improvements</h3>
      <p className="muted">
        Recurring review findings become proposed checks (bans, boundaries, verify commands, types, tests). Approving
        one drafts a plan that adds the check to the repo. Prose rules are the last resort: up to 5 approved ones
        reach prompts. Nothing changes until you decide.
      </p>
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => act(api.analyzeLearning)}>
        Analyze recent runs
      </button>
      <DataState state={res.state} onRetry={res.reload}>
        {(l: LearningState) =>
          l.proposals.length === 0 ? (
            <p className="muted">No proposals yet (a reason needs 3+ repeats and 25%+ of them).</p>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Proposal</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Evidence</th>
                  <th scope="col">Status</th>
                  <th scope="col">Decision</th>
                </tr>
              </thead>
              <tbody>
                {l.proposals.map((p) => (
                  <tr key={p.id}>
                    <td>{p.summary}</td>
                    <td>{p.kind}</td>
                    <td className="mono">
                      {p.reason ?? "?"} × {p.count ?? "?"}
                    </td>
                    <td>
                      {p.status}
                      {p.checkEpicId ? <span className="muted"> · check plan drafted ({p.checkEpicId})</span> : null}
                    </td>
                    <td>
                      {p.status === "approved" ? (
                        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => act(() => api.decideLesson(p.id, "retire"))}>
                          Retire
                        </button>
                      ) : (
                        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => act(() => api.decideLesson(p.id, "approve"))}>
                          Approve
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
      </DataState>
    </>
  );
}
