import { api } from "../api/client";
import { DataState } from "../components/DataState";
import { useResource } from "../hooks/useResource";
import { formatTokens, formatWhen } from "../lib/format";

type ContextPayload = {
  baseline?: {
    periodStartUtc?: string;
    periodEndUtc?: string;
    uncachedInput?: number;
    cacheRead?: number;
    cacheWrite?: number;
    output?: number;
    total?: number;
    numericChargesUsd?: string;
    missingEvents?: number;
    reportedEvents?: number;
  };
  scenarios?: Array<Record<string, string>>;
  freshness?: string;
  asOf?: string;
  ledgerSeparated?: boolean;
};

function scenariosToCsv(rows: Array<Record<string, string>>) {
  if (!rows.length) return "note\nno_scenario_rows\n";
  const keys = Object.keys(rows[0]);
  const esc = (v: string) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [
    keys.map(esc).join(","),
    ...rows.map((r) => keys.map((k) => esc(r[k])).join(",")),
    "# non-ledger scenario export — illustrative only",
  ];
  return `${lines.join("\n")}\n`;
}

function downloadCsv(filename: string, csv: string) {
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function ContextPage() {
  const { state, reload } = useResource(() => api.getContextIntelligence(), []);

  return (
    <div className="page">
      <header className="page-head">
        <p className="page-kicker">
          <span className="route">Context</span>
          <span className="slash" aria-hidden="true">
            /
          </span>
          <span className="path">/v1/context</span>
        </p>
        <h1>Context intelligence</h1>
        <p>
          Historical aggregate and what-if scenarios. Scenarios never enter the cash ledger.
        </p>
      </header>

      <DataState state={state} onRetry={reload}>
        {(data: ContextPayload) => {
          const b = data.baseline || {};
          const hit =
            b.total && b.cacheRead != null
              ? ((b.cacheRead / b.total) * 100).toFixed(2)
              : null;
          return (
            <>
              <section className="panel" aria-labelledby="baseline-title">
                <div className="section-head">
                  <h2 id="baseline-title">Historical aggregate</h2>
                  <p>
                    Freshness: {data.freshness || "fixture"} ·{" "}
                    {formatWhen(data.asOf || b.periodEndUtc)}
                  </p>
                </div>
                {hit != null ? (
                  <p className="hit-callout">
                    {hit}%
                    <span>observed cache hit</span>
                  </p>
                ) : null}
                <dl className="kv compact">
                  <div>
                    <dt>Uncached input</dt>
                    <dd>{formatTokens(b.uncachedInput)}</dd>
                  </div>
                  <div>
                    <dt>Cache read</dt>
                    <dd>{formatTokens(b.cacheRead)}</dd>
                  </div>
                  <div>
                    <dt>Cache write</dt>
                    <dd>{formatTokens(b.cacheWrite)}</dd>
                  </div>
                  <div>
                    <dt>Output</dt>
                    <dd>{formatTokens(b.output)}</dd>
                  </div>
                  <div>
                    <dt>Total tokens</dt>
                    <dd>{formatTokens(b.total)}</dd>
                  </div>
                  <div>
                    <dt>Observed hit %</dt>
                    <dd>{hit != null ? `${hit}%` : "unknown"}</dd>
                  </div>
                  <div>
                    <dt>Numeric charges</dt>
                    <dd>{b.numericChargesUsd != null ? `$${b.numericChargesUsd}` : "unknown"}</dd>
                  </div>
                  <div>
                    <dt>Coverage</dt>
                    <dd>
                      {b.reportedEvents != null && b.missingEvents != null
                        ? `${b.reportedEvents} reported / ${b.missingEvents} missing`
                        : "unknown"}
                    </dd>
                  </div>
                </dl>
              </section>

              <section className="panel" aria-labelledby="scenario-title">
                <div className="section-head row">
                  <div>
                    <h2 id="scenario-title">Scenarios (not ledger)</h2>
                    <p>
                      {data.ledgerSeparated === false
                        ? "Warning: scenario channel not isolated"
                        : "Illustrative rates only — separated from actual settlements."}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={!data.scenarios?.length}
                    onClick={() =>
                      downloadCsv(
                        "seos-context-scenarios.csv",
                        scenariosToCsv(data.scenarios || []),
                      )
                    }
                  >
                    Export CSV
                  </button>
                </div>
                {(data.scenarios || []).length === 0 ? (
                  <p className="muted">No scenario rows loaded.</p>
                ) : (
                  <table className="data-table">
                    <thead>
                      <tr>
                        {Object.keys(data.scenarios![0]).map((k) => (
                          <th key={k} scope="col">
                            {k}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {data.scenarios!.slice(0, 12).map((row, i) => (
                        <tr key={i}>
                          {Object.values(row).map((v, j) => (
                            <td key={j} className="mono">
                              {v}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>
            </>
          );
        }}
      </DataState>
    </div>
  );
}
