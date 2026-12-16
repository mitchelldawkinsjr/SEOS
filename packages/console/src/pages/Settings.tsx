import { useState } from "react";
import { api, type SettingRow } from "../api/client";
import { DataState } from "../components/DataState";
import { useResource } from "../hooks/useResource";

const SOURCE_LABEL: Record<SettingRow["source"], string> = {
  owner: "your switch",
  policy: "policy file",
  environment: "server env",
  default: "default",
};

/** Switches that already have an owner endpoint; everything else is read-only for now. */
const SWITCHES: Record<string, { on: string; off: string; set: (next: boolean) => Promise<unknown> }> = {
  autoMerge: {
    on: "Review-approved PRs will merge without a second click.",
    off: "Review-approved PRs will wait for you to merge them.",
    set: (next) => api.setAutoMerge(next),
  },
  autoScope: {
    on: "Narrow scope-change requests will be approved and the stream resumed.",
    off: "Every scope-change request will wait for you.",
    set: (next) => api.setAutoScope(next),
  },
};

function formatValue(row: SettingRow) {
  if (typeof row.value === "boolean") return row.value ? "On" : "Off";
  if (row.value === null || row.value === "") return "—";
  return String(row.value);
}

export function SettingsPage() {
  const { state, reload } = useResource(() => api.getSettings(), []);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function flip(row: SettingRow) {
    const sw = SWITCHES[row.key];
    if (!sw) return;
    const next = !row.value;
    setBusyKey(row.key);
    setNote(null);
    try {
      await sw.set(next);
      setNote(`${row.label} is ${next ? "on" : "off"}. ${next ? sw.on : sw.off}`);
      await reload();
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div className="page">
      <header className="page-head">
        <p className="page-kicker">
          <span className="route">Settings</span>
          <span className="slash" aria-hidden="true">
            /
          </span>
          <span className="path">/v1/settings</span>
        </p>
        <h1>Settings</h1>
        <p>How SEOS runs right now, and where each value comes from.</p>
      </header>

      {note ? (
        <p className="state-copy" role="status">
          {note}
        </p>
      ) : null}

      <DataState
        state={state}
        onRetry={reload}
        empty={state.status === "success" && !(state.data.settings || []).length}
        emptyMessage="The control plane returned no settings."
      >
        {(data) => {
          const rows = data.settings || [];
          const groups = [...new Set(rows.map((r) => r.group))];
          return groups.map((group) => (
            <section key={group} className="panel" aria-labelledby={`settings-${group}`}>
              <div className="section-head">
                <h2 id={`settings-${group}`}>{group}</h2>
              </div>
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Setting</th>
                    <th scope="col">Value</th>
                    <th scope="col">Comes from</th>
                    <th scope="col">What it does</th>
                  </tr>
                </thead>
                <tbody>
                  {rows
                    .filter((r) => r.group === group)
                    .map((row) => {
                      const sw = SWITCHES[row.key];
                      return (
                        <tr key={row.key}>
                          <th scope="row">{row.label}</th>
                          <td className="mono">
                            {formatValue(row)}
                            {sw ? (
                              <button
                                type="button"
                                className="btn btn-secondary btn-inline"
                                disabled={busyKey !== null}
                                aria-label={`Turn ${row.value ? "off" : "on"} ${row.label}`}
                                onClick={() => void flip(row)}
                              >
                                {busyKey === row.key ? "Updating…" : row.value ? "Turn off" : "Turn on"}
                              </button>
                            ) : null}
                          </td>
                          <td>
                            <span className="pill tight" title={row.envKey || undefined}>
                              {SOURCE_LABEL[row.source] || row.source}
                            </span>
                          </td>
                          <td>{row.notes}</td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </section>
          ));
        }}
      </DataState>
    </div>
  );
}
