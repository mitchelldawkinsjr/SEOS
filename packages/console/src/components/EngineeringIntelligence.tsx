import { api, type EngineeringIntelligence as Metrics } from "../api/client";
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
            <dl className="metric-strip cols-4" aria-label="Efficiency metrics">
              <div>
                <dt>First-pass acceptance</dt>
                <dd className="mono">{pct(m.firstPassAcceptance)}</dd>
                <dd className="muted">target ≥ 80% · {m.reviewedStreams} reviewed</dd>
              </div>
              <div>
                <dt>Attempts / workstream</dt>
                <dd className="mono">{num(m.attemptsPerStream)}</dd>
                <dd className="muted">target ≤ 1.5</dd>
              </div>
              <div>
                <dt>Session reuse</dt>
                <dd className="mono">{pct(m.sessionReuse)}</dd>
                <dd className="muted">not instrumented until P4</dd>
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
    </section>
  );
}
