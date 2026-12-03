import { api, listField } from "../api/client";
import type { Budget, UsageSlice } from "../api/types";
import { DataState } from "../components/DataState";
import { MoneyCell } from "../components/MoneyCell";
import { useResource } from "../hooks/useResource";
import { describeRuntimePosture, formatTokens, formatWhen } from "../lib/format";

export function EconomicsPage() {
  const usage = useResource(() => api.getUsage(), []);
  const budgets = useResource(() => api.getBudgets(), []);
  const caps = useResource(() => api.getCapabilities(), []);

  return (
    <div className="page">
      <header className="page-head">
        <p className="page-kicker">
          <span className="route">Economics</span>
          <span className="slash" aria-hidden="true">
            /
          </span>
          <span className="path">/v1/economics</span>
        </p>
        <h1>Model economics</h1>
        <p>
          Metered vs estimated costs. Unknown values stay labeled — never coerced to zero.
        </p>
      </header>

      <dl className="metric-strip cols-4" aria-label="Spend posture">
        <div>
          <dt>Spend posture</dt>
          <dd className={caps.state.status === "success" && describeRuntimePosture(caps.state.data).warning ? "metric-warn" : undefined}>
            {caps.state.status === "success"
              ? describeRuntimePosture(caps.state.data).label
              : "unknown"}
          </dd>
        </div>
        <div>
          <dt>Org metered cap</dt>
          <dd>
            {budgets.state.status === "success" ? (
              <MoneyCell
                micros={
                  listField<Budget>(budgets.state.data, ["budgets", "items"]).find(
                    (b) => b.capMicros != null,
                  )?.capMicros
                }
              />
            ) : (
              "unknown"
            )}
          </dd>
        </div>
        <div>
          <dt>Reserved exposure</dt>
          <dd>
            {budgets.state.status === "success" ? (
              <MoneyCell
                micros={
                  listField<Budget>(budgets.state.data, ["budgets", "items"]).find(
                    (b) => b.reservedMicros != null,
                  )?.reservedMicros
                }
              />
            ) : (
              "unknown"
            )}
          </dd>
        </div>
        <div>
          <dt>Actual spent</dt>
          <dd>
            {usage.state.status === "success" && usage.state.data.totals ? (
              <MoneyCell micros={usage.state.data.totals.actualCostMicros} />
            ) : budgets.state.status === "success" ? (
              <MoneyCell
                micros={
                  listField<Budget>(budgets.state.data, ["budgets", "items"]).find(
                    (b) => b.spentMicros != null,
                  )?.spentMicros
                }
              />
            ) : (
              "unknown"
            )}
          </dd>
        </div>
      </dl>

      <section className="panel" aria-labelledby="matrix-title">
        <div className="section-head">
          <h2 id="matrix-title">Owner matrix</h2>
          <p>Subscription floor $50. Soft architecture mix — not a hard meter.</p>
        </div>
        <div className="matrix-floor" role="list">
          <article className="matrix-card" role="listitem">
            <h3>OpenCode Go</h3>
            <p className="mono money">$10</p>
            <p>GLM 5.3 · DeepSeek Flash</p>
          </article>
          <article className="matrix-card" role="listitem">
            <h3>Claude Pro</h3>
            <p className="mono money">$20</p>
            <p>Sonnet 5.5 · Opus 5.5</p>
          </article>
          <article className="matrix-card" role="listitem">
            <h3>ChatGPT Plus</h3>
            <p className="mono money">$20</p>
            <p>GPT-6.2 Sol · GPT-6.2 Astra · Codex</p>
          </article>
        </div>
        <div className="guidance-chips" aria-label="Architecture model mix">
          <span className="chip chip-sol">GPT-6.2 Sol · ~75% routine architecture</span>
          <span className="chip chip-astra">GPT-6.2 Astra · ~25% complex architect</span>
          <span className="chip chip-mute">soft targetShare · not enforced</span>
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
              <td>Reviewer / review+implement</td>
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
          Intentional OFF: Bedrock/Ergo · metered reserve · auto-merge · warming
        </p>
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

      <section className="panel" aria-labelledby="usage-title">
        <div className="section-head">
          <h2 id="usage-title">Usage</h2>
          <p>Provider-reported counters with provenance. Estimated ≠ billed.</p>
        </div>
        <DataState state={usage.state} onRetry={usage.reload}>
          {(data) => {
            const slices = listField<UsageSlice>(data, ["slices", "items"]);
            const totals = data.totals;
            return (
              <>
                {totals ? (
                  <dl className="kv compact">
                    <div>
                      <dt>Input</dt>
                      <dd>{formatTokens(totals.inputTokens)}</dd>
                    </div>
                    <div>
                      <dt>Cache read</dt>
                      <dd>{formatTokens(totals.cacheReadTokens)}</dd>
                    </div>
                    <div>
                      <dt>Cache write</dt>
                      <dd>{formatTokens(totals.cacheWriteTokens)}</dd>
                    </div>
                    <div>
                      <dt>Output</dt>
                      <dd>{formatTokens(totals.outputTokens)}</dd>
                    </div>
                    <div>
                      <dt>Actual cost</dt>
                      <dd>
                        <MoneyCell micros={totals.actualCostMicros} />
                      </dd>
                    </div>
                    <div>
                      <dt>Estimated</dt>
                      <dd>
                        <MoneyCell micros={totals.estimatedCostMicros} estimated />
                      </dd>
                    </div>
                  </dl>
                ) : null}

                {slices.length === 0 ? (
                  <div className="state-block" role="status">
                    <p className="state-title">Empty</p>
                    <p className="state-copy">No usage slices observed yet.</p>
                  </div>
                ) : (
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th scope="col">Model</th>
                        <th scope="col">Input</th>
                        <th scope="col">Cache R/W</th>
                        <th scope="col">Output</th>
                        <th scope="col">Actual</th>
                        <th scope="col">Estimated</th>
                        <th scope="col">Provenance</th>
                        <th scope="col">As of</th>
                      </tr>
                    </thead>
                    <tbody>
                      {slices.map((s, i) => (
                        <tr key={s.id || `${s.modelId}-${i}`}>
                          <td className="mono">{s.modelId || "unknown"}</td>
                          <td>{formatTokens(s.inputTokens)}</td>
                          <td>
                            {formatTokens(s.cacheReadTokens)} / {formatTokens(s.cacheWriteTokens)}
                          </td>
                          <td>{formatTokens(s.outputTokens)}</td>
                          <td>
                            <MoneyCell micros={s.actualCostMicros} />
                          </td>
                          <td>
                            <MoneyCell micros={s.estimatedCostMicros} estimated />
                          </td>
                          <td>{s.provenance || s.billingMode || "—"}</td>
                          <td>{formatWhen(s.asOf)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </>
            );
          }}
        </DataState>
      </section>
    </div>
  );
}
