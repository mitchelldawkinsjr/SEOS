import { api, listField } from "../api/client";
import type { Budget, UsageSlice } from "../api/types";
import { DataState } from "../components/DataState";
import { EngineeringIntelligence } from "../components/EngineeringIntelligence";
import { MoneyCell } from "../components/MoneyCell";
import { useResource } from "../hooks/useResource";
import { describeRuntimePosture, formatTokens, formatWhen } from "../lib/format";
import {
  MATRIX_FLOOR,
  effectiveEstimateMicros,
  rollupUsage,
  sharePct,
  shortModel,
} from "../lib/usageEconomics";

function ShareBar({
  value,
  max,
  label,
  tone = "primary",
}: {
  value: number;
  max: number;
  label: string;
  tone?: "primary" | "amber" | "muted";
}) {
  const pct = max > 0 ? Math.min(100, (100 * value) / max) : 0;
  return (
    <div className="share-row" title={label}>
      <div className={`share-track tone-${tone}`} aria-hidden="true">
        <span className="share-fill" style={{ width: `${pct}%` }} />
      </div>
      <span className="share-label mono">{label}</span>
    </div>
  );
}

export function EconomicsPage() {
  const usage = useResource(() => api.getUsage(), []);
  const budgets = useResource(() => api.getBudgets(), []);
  const caps = useResource(() => api.getCapabilities(), []);

  const slices =
    usage.state.status === "success"
      ? listField<UsageSlice>(usage.state.data, ["slices", "items"])
      : [];
  const rollup = rollupUsage(slices);
  const maxModelRuns = Math.max(1, ...rollup.byModel.map((b) => b.runs));
  const floorTotalUsd = MATRIX_FLOOR.reduce((a, f) => a + f.floorUsd, 0);

  return (
    <div className="page">
      <header className="page-head">
        <p className="page-kicker">
          <span className="route">Economics</span>
          <span className="slash" aria-hidden="true">
            /
          </span>
          <span className="path">/v1/usage</span>
        </p>
        <h1>Model economics</h1>
        <p>
          Live matrix usage, API-equivalent dollar estimates, and subscription floor. Unknown cash
          stays labeled — never coerced to zero.
        </p>
      </header>

      <dl className="metric-strip cols-5" aria-label="Matrix spend posture">
        <div>
          <dt>Spend posture</dt>
          <dd
            className={
              caps.state.status === "success" && describeRuntimePosture(caps.state.data).warning
                ? "metric-warn"
                : undefined
            }
          >
            {caps.state.status === "success"
              ? describeRuntimePosture(caps.state.data).label
              : "unknown"}
          </dd>
        </div>
        <div>
          <dt>Observed runs</dt>
          <dd className="mono">{rollup.runs || "—"}</dd>
        </div>
        <div>
          <dt>Tokens in / out</dt>
          <dd className="mono">
            {formatTokens(rollup.inputTokens || null)}
            <span className="muted"> / </span>
            {formatTokens(rollup.outputTokens || null)}
          </dd>
        </div>
        <div>
          <dt>API-eq estimate</dt>
          <dd>
            <MoneyCell micros={rollup.estimatedMicros} estimated />
          </dd>
        </div>
        <div>
          <dt>Metered cash</dt>
          <dd>
            <MoneyCell micros={rollup.actualMicros} />
          </dd>
        </div>
      </dl>

      <EngineeringIntelligence />

      <section className="panel" aria-labelledby="matrix-perf-title">
        <div className="section-head">
          <h2 id="matrix-perf-title">Matrix performance</h2>
          <p>
            Subscription floor ${floorTotalUsd}/mo. API-eq is what these tokens would cost on list
            rates — not what the subscriptions billed.
          </p>
        </div>
        <div className="matrix-floor" role="list">
          {MATRIX_FLOOR.map((floor) => {
            const bucket = rollup.byProvider.find((b) => floor.match.test(b.key)) || {
              key: floor.provider,
              runs: 0,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              estimatedMicros: 0,
              actualMicros: 0,
              estimatedKnown: false,
              actualKnown: false,
            };
            const runShare = sharePct(bucket.runs, rollup.runs || 1);
            return (
              <article className="matrix-card" role="listitem" key={floor.provider}>
                <h3>{floor.provider}</h3>
                <p className="mono money">${floor.floorUsd}</p>
                <p>{floor.models}</p>
                <dl className="matrix-stats">
                  <div>
                    <dt>Runs</dt>
                    <dd className="mono">
                      {bucket.runs} <span className="muted">({runShare}%)</span>
                    </dd>
                  </div>
                  <div>
                    <dt>API-eq</dt>
                    <dd>
                      <MoneyCell
                        micros={bucket.estimatedKnown ? bucket.estimatedMicros : null}
                        estimated
                      />
                    </dd>
                  </div>
                </dl>
                <ShareBar
                  value={bucket.runs}
                  max={Math.max(1, rollup.runs)}
                  label={`${runShare}% of runs`}
                />
              </article>
            );
          })}
        </div>

        <div className="econ-split">
          <div>
            <h3 className="econ-subhead">Model mix</h3>
            {rollup.byModel.length === 0 ? (
              <p className="muted">No model usage observed yet.</p>
            ) : (
              <ul className="share-list">
                {rollup.byModel.map((b) => (
                  <li key={b.key}>
                    <div className="share-meta">
                      <span className="mono">{b.key}</span>
                      <span className="muted">
                        {b.runs} runs · {formatTokens(b.inputTokens)} in ·{" "}
                        <MoneyCell
                          micros={b.estimatedKnown ? b.estimatedMicros : null}
                          estimated
                        />
                      </span>
                    </div>
                    <ShareBar
                      value={b.runs}
                      max={maxModelRuns}
                      label={`${sharePct(b.runs, rollup.runs)}%`}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <h3 className="econ-subhead">Role mix</h3>
            {rollup.byRole.length === 0 ? (
              <p className="muted">No role attribution yet.</p>
            ) : (
              <ul className="share-list">
                {rollup.byRole.map((b) => (
                  <li key={b.key}>
                    <div className="share-meta">
                      <span className="mono">{b.key}</span>
                      <span className="muted">
                        {b.runs} ·{" "}
                        <MoneyCell
                          micros={b.estimatedKnown ? b.estimatedMicros : null}
                          estimated
                        />
                      </span>
                    </div>
                    <ShareBar
                      value={b.runs}
                      max={Math.max(1, ...rollup.byRole.map((r) => r.runs))}
                      label={`${sharePct(b.runs, rollup.runs)}%`}
                      tone="amber"
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
        <div className="guidance-chips" aria-label="Architecture model mix">
          <span className="chip chip-sol">GPT-6.2 Sol · ~75% routine architecture</span>
          <span className="chip chip-astra">GPT-6.2 Astra · ~25% complex architect</span>
          <span className="chip chip-mute">soft targetShare · not enforced</span>
        </div>
      </section>

      <section className="panel" aria-labelledby="matrix-title">
        <div className="section-head">
          <h2 id="matrix-title">Owner matrix</h2>
          <p>Role → model routing. Intentional OFF routes stay visible.</p>
        </div>
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">Role</th>
              <th scope="col">Model</th>
              <th scope="col">Provider</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Complex architect</td>
              <td className="mono">GPT-6.2 Astra</td>
              <td>ChatGPT Plus</td>
              <td>
                <span className="pill live">live</span>
              </td>
            </tr>
            <tr>
              <td>Architect</td>
              <td className="mono">GPT-6.2 Sol</td>
              <td>ChatGPT Plus</td>
              <td>
                <span className="pill live">live</span>
              </td>
            </tr>
            <tr>
              <td>Routine reviewer</td>
              <td className="mono">GPT-6.2 Sol</td>
              <td>ChatGPT Plus</td>
              <td>
                <span className="pill live">live</span>
              </td>
            </tr>
            <tr>
              <td>Complex reviewer (acceptance owners, scaffolds)</td>
              <td className="mono">Sonnet 5.5</td>
              <td>Claude Pro</td>
              <td>
                <span className="pill live">live</span>
              </td>
            </tr>
            <tr>
              <td>Daily implementation</td>
              <td className="mono">GLM 5.3</td>
              <td>OpenCode Go</td>
              <td>
                <span className="pill live">live</span>
              </td>
            </tr>
            <tr>
              <td>Routine implementation (doc/contract streams)</td>
              <td className="mono">DeepSeek Flash</td>
              <td>OpenCode Go</td>
              <td>
                <span className="pill live">live</span>
              </td>
            </tr>
            <tr>
              <td>Verification author</td>
              <td className="mono">GLM 5.3</td>
              <td>OpenCode Go</td>
              <td>
                <span className="pill live">live</span>
              </td>
            </tr>
            <tr>
              <td>Verification runner</td>
              <td className="mono">No LLM</td>
              <td>Worker (.seos/verify.json)</td>
              <td>
                <span className="pill live">live</span>
              </td>
            </tr>
            <tr>
              <td>Dispatch engine</td>
              <td className="mono">No LLM</td>
              <td>Control plane</td>
              <td>
                <span className="pill live">live</span>
              </td>
            </tr>
            <tr>
              <td>Coordinator / test / doc</td>
              <td className="mono">DeepSeek Flash</td>
              <td>OpenCode Go</td>
              <td>
                <span className="pill live">live</span>
              </td>
            </tr>
            <tr>
              <td>Complex autonomous</td>
              <td className="mono">Ergo</td>
              <td>Amazon Bedrock</td>
              <td>
                <span className="pill off">OFF</span>
              </td>
            </tr>
            <tr>
              <td>Overflow</td>
              <td className="mono">Best available</td>
              <td>Metered API</td>
              <td>
                <span className="pill off">OFF</span>
              </td>
            </tr>
          </tbody>
        </table>
        <p className="matrix-off-note">
          Intentional OFF: Bedrock/Ergo · metered reserve · warming. Auto-merge toggle lives on
          Status.
        </p>
      </section>

      <section className="panel" aria-labelledby="usage-title">
        <div className="section-head">
          <h2 id="usage-title">Recent usage</h2>
          <p>
            Per-run tokens with cash when metered, otherwise API-equivalent estimate from posted
            list $/MTok. Rate-card fills gaps when the provider reported no price.
          </p>
        </div>
        <DataState state={usage.state} onRetry={usage.reload}>
          {() =>
            slices.length === 0 ? (
              <div className="state-block" role="status">
                <p className="state-title">Empty</p>
                <p className="state-copy">No usage slices observed yet.</p>
              </div>
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">When</th>
                    <th scope="col">WS</th>
                    <th scope="col">Role</th>
                    <th scope="col">Model</th>
                    <th scope="col">Provider</th>
                    <th scope="col">In / out</th>
                    <th scope="col">API-eq</th>
                    <th scope="col">Cash</th>
                    <th scope="col">Source</th>
                  </tr>
                </thead>
                <tbody>
                  {slices.slice(0, 40).map((s, i) => {
                    const est = effectiveEstimateMicros(s);
                    return (
                      <tr key={s.id || `${s.modelId}-${i}`}>
                        <td>{formatWhen(s.asOf)}</td>
                        <td className="mono">{s.workstreamKey || "—"}</td>
                        <td>{s.role || s.usageClass || "—"}</td>
                        <td className="mono" title={s.modelId || undefined}>
                          {shortModel(s.modelId) || "unknown"}
                        </td>
                        <td>{s.provider || "—"}</td>
                        <td className="mono">
                          {formatTokens(s.inputTokens)}
                          <span className="muted"> / </span>
                          {formatTokens(s.outputTokens)}
                        </td>
                        <td>
                          <MoneyCell micros={est.micros} estimated />
                          {est.source === "rate-card" ? (
                            <span className="tag-est" title={est.rateLabel}>
                              {" "}
                              rate
                            </span>
                          ) : null}
                        </td>
                        <td>
                          <MoneyCell micros={s.actualCostMicros} />
                        </td>
                        <td className="muted">
                          {s.billingMode || "—"}
                          {s.outcome && s.outcome !== "ok" ? ` · ${s.outcome}` : ""}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )
          }
        </DataState>
      </section>

      <section className="panel" aria-labelledby="budgets-title">
        <div className="section-head">
          <h2 id="budgets-title">Budgets</h2>
          <p>Authorized spend caps and reservations.</p>
        </div>
        <DataState
          state={budgets.state}
          onRetry={budgets.reload}
          empty={
            budgets.state.status === "success" &&
            listField<Budget>(budgets.state.data, ["budgets", "items"]).length === 0
          }
          emptyMessage="No budgets configured."
        >
          {(data) => (
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Budget</th>
                  <th scope="col">Period</th>
                  <th scope="col">Cap</th>
                  <th scope="col">Reserved</th>
                  <th scope="col">Spent</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {listField<Budget>(data, ["budgets", "items"]).map((b) => (
                  <tr key={b.id}>
                    <td>{b.name || b.id}</td>
                    <td>{b.period || "—"}</td>
                    <td>
                      <MoneyCell micros={b.capMicros} />
                    </td>
                    <td>
                      <MoneyCell micros={b.reservedMicros} />
                    </td>
                    <td>
                      <MoneyCell micros={b.spentMicros} />
                    </td>
                    <td>{b.status || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </DataState>
      </section>
    </div>
  );
}
