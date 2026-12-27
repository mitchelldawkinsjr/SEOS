import { useState } from "react";
import { Link } from "react-router-dom";
import { api, getApiConfig, listField } from "../api/client";
import type { Agent } from "../api/types";
import { DataState } from "../components/DataState";
import { useResource } from "../hooks/useResource";
import { describeRuntimePosture, formatWhen } from "../lib/format";
import { cloudAgentName, cloudSentence } from "../lib/workerStrip";

export function OnboardingPage() {
  const { state, reload } = useResource(() => api.getCapabilities(), []);
  const agents = useResource(() => api.getAgents(), []);
  const doctor = useResource(() => api.getDoctor(), []);
  const doctorChecks =
    doctor.state.status === "success"
      ? ((doctor.state.data as { checks?: { name: string; ok: boolean; detail?: string | null }[] }).checks || [])
      : [];
  const needsYou = useResource(() => api.getNeedsYou(), []);
  const { apiUrl, token } = getApiConfig();
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeNote, setMergeNote] = useState<string | null>(null);
  const pendingCount = needsYou.state.status === "success" ? needsYou.state.data.count : null;
  const autoMerge =
    state.status === "success"
      ? Boolean(state.data.autoMerge ?? state.data.capabilities?.autoMerge)
      : false;

  async function toggleAutoMerge(next: boolean) {
    const verb = next ? "Turn ON auto-merge" : "Turn OFF auto-merge";
    const detail = next
      ? "Review-ok PRs will squash-merge without a second human click. Continue?"
      : "Review-ok PRs will wait for a human merge again. Continue?";
    if (!window.confirm(`${verb}\n\n${detail}`)) return;
    setMergeBusy(true);
    setMergeNote(null);
    try {
      const res = await api.setAutoMerge(next);
      const swept = Array.isArray(res.data?.swept) ? res.data.swept.length : 0;
      setMergeNote(
        next
          ? swept
            ? `Auto-merge ON — attempted ${swept} waiting PR(s).`
            : "Auto-merge ON."
          : "Auto-merge OFF.",
      );
      await Promise.all([reload(), doctor.reload()]);
    } catch (err) {
      setMergeNote(err instanceof Error ? err.message : String(err));
    } finally {
      setMergeBusy(false);
    }
  }

  return (
    <div className="page">
      <header className="page-head row" aria-labelledby="status-title">
        <div>
          <p className="page-kicker">
            <span className="route">Status</span>
            <span className="slash" aria-hidden="true">
              /
            </span>
            <span className="path">/v1/capabilities</span>
          </p>
          <h1 id="status-title">Control plane status</h1>
          <p>
            Authenticated against <code className="mono">{apiUrl}</code> with Bearer{" "}
            <code className="mono">{token ? "••••" : "(empty)"}</code>. Legacy{" "}
            <code className="mono">/healthz</code> stays open; V2 routes require auth.
          </p>
          {mergeNote ? (
            <p className="tick-note" role="status">
              {mergeNote}
            </p>
          ) : null}
        </div>
        <div className="hero-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void Promise.all([reload(), agents.reload(), doctor.reload()])}
          >
            <span className="material-symbols-outlined" aria-hidden="true">
              refresh
            </span>
            Refresh
          </button>
          <Link className="btn btn-secondary" to="/needs-you">
            Needs you{pendingCount != null ? ` (${pendingCount})` : ""}
          </Link>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={mergeBusy || state.status !== "success"}
            title={
              autoMerge
                ? "Review-ok PRs squash-merge without a second click"
                : "Review-ok PRs wait for a human merge"
            }
            onClick={() => void toggleAutoMerge(!autoMerge)}
          >
            {mergeBusy
              ? "Updating…"
              : autoMerge
                ? "Auto-merge ON — turn off"
                : "Auto-merge OFF — turn on"}
          </button>
          <Link className="btn btn-primary" to="/epics">
            Open epics
          </Link>
        </div>
      </header>

      <DataState state={state} onRetry={reload}>
        {(caps) => {
          const flags = caps.capabilities || {};
          const probes = caps.probes || [];
          const adapters = caps.adapters || [];
          const posture = describeRuntimePosture(caps);

          return (
            <>
              <dl className="metric-strip cols-5" aria-label="Runtime posture">
                <div>
                  <dt>Mode</dt>
                  <dd className={posture.warning ? "metric-warn" : undefined}>{posture.label}</dd>
                </div>
                <div>
                  <dt>Freshness</dt>
                  <dd>
                    {formatWhen(
                      caps.asOf || (state.status === "success" ? state.fetchedAt : null),
                    )}
                  </dd>
                </div>
                <div>
                  <dt>GitHub</dt>
                  <dd>{flags.githubConnected ? "connected" : "not connected"}</dd>
                </div>
                <div>
                  <dt>Cezar</dt>
                  <dd>{flags.cezarConnected ? "connected" : "not connected"}</dd>
                </div>
                <div>
                  <dt>Spend</dt>
                  <dd className={flags.spendEnabled ? undefined : "metric-warn"}>
                    {flags.spendEnabled ? "enabled" : "disabled"}
                  </dd>
                </div>
              </dl>

              <div className="ops-grid">
                <div className="status-grid">
                  <section className="surface-panel" aria-labelledby="agents-title">
                    <div className="section-head">
                      <h2 id="agents-title">Agent roster</h2>
                      <p>Workers seen in the last 6 hours and the run each one holds.</p>
                      {agents.state.status === "success" && agents.state.data.cloud ? (
                        <p>{cloudSentence(agents.state.data.cloud, Date.now())}.</p>
                      ) : null}
                    </div>
                    <DataState
                      state={agents.state}
                      onRetry={agents.reload}
                      empty={
                        agents.state.status === "success" &&
                        listField<Agent>(agents.state.data, ["agents", "items"]).length === 0
                      }
                      emptyMessage="No workers have checked in during the last 6 hours."
                    >
                      {(data) => {
                        const rows = listField<Agent>(data, ["agents", "items"]);
                        return (
                          <table className="data-table">
                            <thead>
                              <tr>
                                <th scope="col">Worker</th>
                                <th scope="col">Status</th>
                                <th scope="col">Assignment</th>
                                <th scope="col">Model</th>
                                <th scope="col">Since</th>
                              </tr>
                            </thead>
                            <tbody>
                              {rows.map((a) => (
                                <tr key={a.id}>
                                  <td>
                                    {a.cloud ? cloudAgentName(a.agent) : a.displayName}
                                    <br />
                                    <span className="muted mono">{a.cloud ? "cloud" : a.runtime || "—"}</span>
                                  </td>
                                  <td>
                                    <span
                                      className={
                                        a.status?.startsWith("running")
                                          ? "pill pill-teal tight"
                                          : a.status === "offline"
                                            ? "pill pill-danger tight"
                                            : "pill tight"
                                      }
                                    >
                                      {a.status || "unknown"}
                                    </span>
                                  </td>
                                  <td>
                                    {a.currentAssignment ? (
                                      a.epicId ? (
                                        <Link to={`/epics/${encodeURIComponent(a.epicId)}`}>{a.currentAssignment}</Link>
                                      ) : (
                                        a.currentAssignment
                                      )
                                    ) : (
                                      "—"
                                    )}
                                    {a.role ? <span className="muted"> ({a.role})</span> : null}
                                  </td>
                                  <td className="mono">{a.modelAlias || "—"}</td>
                                  <td>
                                    {a.since ? formatWhen(a.since) : "—"}
                                    <br />
                                    <span className="muted">seen {formatWhen(a.lastSeenAt)}</span>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        );
                      }}
                    </DataState>
                  </section>

                  <section className="surface-panel" aria-labelledby="adapters-title">
                    <div className="section-head">
                      <h2 id="adapters-title">Adapters</h2>
                      <p>Bound execution and source-control adapters.</p>
                    </div>
                    {adapters.length > 0 ? (
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th scope="col">Adapter</th>
                            <th scope="col">Status</th>
                            <th scope="col">Supported</th>
                          </tr>
                        </thead>
                        <tbody>
                          {adapters.map((a) => (
                            <tr key={a.id}>
                              <td>{a.name || a.id}</td>
                              <td className="mono">{a.status || "—"}</td>
                              <td>
                                {a.supported === false ? "no" : a.supported ? "yes" : "unknown"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <p className="muted">No adapters reported.</p>
                    )}
                  </section>
                </div>

                <div className="status-grid">
                <section className="surface-panel" aria-labelledby="probes-title">
                  <div className="section-head">
                    <h2 id="probes-title">Capability probes</h2>
                    <p>Doctor checks from the control plane (<code>/v1/doctor</code>); a red required check fails closed.</p>
                  </div>
                  {doctorChecks.length > 0 ? (
                    <ul className="plain-list">
                      {doctorChecks.map((p) => (
                        <li key={p.name}>
                          <span className={p.ok ? "dot ok" : "dot bad"} aria-hidden="true" />
                          <span>
                            <span className="visually-hidden">{p.ok ? "OK: " : "Failing: "}</span>
                            <code className="mono">{p.name}</code>
                            {p.detail ? ` — ${p.detail}` : ""}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : doctor.state.status === "loading" ? (
                    <p className="muted">Running doctor checks…</p>
                  ) : probes.length > 0 ? (
                    <ul className="plain-list">
                      {probes.map((p) => (
                        <li key={p.name}>
                          <span className={p.ok ? "dot ok" : "dot bad"} aria-hidden="true" />
                          <span>
                            <code className="mono">{p.name}</code>
                            {p.detail ? ` — ${p.detail}` : ""}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted">
                      No probe matrix returned yet. Backend should expose adapter capability flags under{" "}
                      <code>/v1/capabilities</code>.
                    </p>
                  )}

                </section>

                  <section className="surface-panel low" aria-labelledby="ready-title">
                    <div className="section-head">
                      <h2 id="ready-title">Operator readiness</h2>
                      <p>What is safe to do from this console right now.</p>
                    </div>
                    <ul className="readiness">
                      <li>
                        <span className="material-symbols-outlined" aria-hidden="true">
                          {token ? "check_circle" : "pending_actions"}
                        </span>
                        <p>
                          <strong>Control plane authentication</strong>
                          {token
                            ? "Bearer token is present. V2 routes accept this session."
                            : "No control-plane token in this browser. V2 routes will fail closed."}
                        </p>
                      </li>
                      <li>
                        <span className="material-symbols-outlined" aria-hidden="true">
                          {adapters.some((a) => a.supported !== false) ? "check_circle" : "pending_actions"}
                        </span>
                        <p>
                          <strong>Runtime adapter</strong>
                          {adapters.length
                            ? adapters
                                .map(
                                  (a) =>
                                    `${a.name || a.id} ${a.status || (a.supported === false ? "unsupported" : "bound")}`,
                                )
                                .join("; ")
                            : "No adapter binding reported yet."}
                          {flags.githubConnected ? "" : " GitHub is not connected."}
                        </p>
                      </li>
                      <li>
                        <span
                          className={
                            posture.warning
                              ? "material-symbols-outlined wait"
                              : "material-symbols-outlined"
                          }
                          aria-hidden="true"
                        >
                          {posture.warning ? "pending_actions" : "check_circle"}
                        </span>
                        <p>
                          <strong>{posture.warning ? "Spend stays off" : "Metered spend is on"}</strong>
                          {posture.warning
                            ? "Run dry-run epics in Epics, or authorize a budget in Economics before any live provider call."
                            : posture.detail}
                        </p>
                      </li>
                    </ul>
                  </section>
                </div>
              </div>
            </>
          );
        }}
      </DataState>
    </div>
  );
}
