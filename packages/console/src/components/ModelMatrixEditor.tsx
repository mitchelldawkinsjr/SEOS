import { useState } from "react";
import { api, type ModelMatrix } from "../api/client";
import { useResource } from "../hooks/useResource";
import { DataState } from "./DataState";

function MatrixForm({ matrix, refresh }: { matrix: ModelMatrix; refresh: () => Promise<void> }) {
  const [draft, setDraft] = useState<Record<string, string>>({ ...matrix.overrides });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(matrix.revision);
  const [savedOverrides, setSavedOverrides] = useState(matrix.overrides);
  const changed = JSON.stringify(draft) !== JSON.stringify(savedOverrides);

  function select(role: string, label: string, defaultLabel: string) {
    setDraft((prev) => {
      const next = { ...prev };
      if (label === defaultLabel) delete next[role];
      else next[role] = label;
      return next;
    });
    setMessage("");
    setError("");
  }

  function maximumUsage() {
    // Keep review independent, complex verification stronger, and escalation available.
    const cheapRoles = ["Coordinator", "Routine implementation", "Daily implementation", "Higher-risk implementation", "Verification author"];
    const next: Record<string, string> = {};
    for (const role of cheapRoles) {
      const row = matrix.rows.find((r) => r.role === role);
      if (row?.editable && row.defaultLabel !== "DeepSeek Flash") next[role] = "DeepSeek Flash";
    }
    setDraft(next);
    setMessage("Maximum usage preset selected. Save to activate.");
    setError("");
  }

  async function save() {
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const { data } = await api.setModelMatrix(revision, draft);
      setRevision(data.revision);
      setSavedOverrides(data.overrides);
      setDraft(data.overrides);
      setMessage("Saved. Applies to subsequent launches.");
      // Persisted response is authoritative; keep the success message visible.
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="hero-actions tight">
        <button className="btn btn-secondary" type="button" disabled={busy} onClick={maximumUsage}>Maximum usage preset</button>
        <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => { setDraft({}); setMessage(""); setError(""); }}>Restore defaults</button>
        <button className="btn btn-primary" type="button" disabled={busy || !changed} onClick={() => void save()}>{busy ? "Saving…" : "Save model matrix"}</button>
        <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => void refresh()}>Refresh saved matrix</button>
      </div>
      <p className="muted">Everyday implementation and verification default to Flash. Maximum usage also starts explicitly complex implementation on Flash while preserving stronger complex verification and independent reviews. Presets replace the draft; save to activate. Choose progressively stronger escalation models.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      <table className="data-table">
        <thead><tr><th scope="col">Role</th><th scope="col">Model</th><th scope="col">Provider</th><th scope="col">Routing</th></tr></thead>
        <tbody>{matrix.rows.map((row) => {
          const label = draft[row.role] || row.defaultLabel;
          const provider = matrix.options.find((option) => option.label === label)?.provider || row.provider;
          const fallback = provider === "Cursor Pro+" && matrix.cursorLive === false ? matrix.cursorFallbackLabel : undefined;
          return <tr key={row.role}>
            <td>{row.role}{row.notes && <p className="muted">{row.notes}</p>}</td>
            <td>{row.editable ? <select aria-label={row.role + " model"} value={label} disabled={busy} onChange={(event) => select(row.role, event.target.value, row.defaultLabel)}>{matrix.options.map((option) => <option key={option.label} value={option.label}>{option.label}</option>)}</select> : <span className="mono">{row.label}</span>}{fallback && <p className="muted" role="note">Cursor off: runs {fallback} (OpenCode Go)</p>}</td>
            <td>{fallback ? "OpenCode Go" : provider}</td>
            <td><span className={"pill " + (row.editable ? "live" : row.label === "No LLM" ? "live" : "off")}>{row.editable ? "Configurable" : row.label === "No LLM" ? "No LLM" : "OFF"}</span></td>
          </tr>;
        })}</tbody>
      </table>
      <p className="matrix-off-note">Only enabled subscription models are selectable. Bedrock, metered routes and deterministic checks are locked. Existing emergency provider environment overrides take precedence. Running and already queued attempts keep their assigned model; saved changes apply to subsequent scheduling decisions.</p>
    </>
  );
}

export function ModelMatrixEditor() {
  const matrix = useResource(() => api.getModelMatrix(), []);
  const [refreshKey, setRefreshKey] = useState(0);
  async function refresh() {
    await matrix.reload();
    setRefreshKey((n) => n + 1);
  }
  return (
    <section className="panel" aria-labelledby="matrix-title">
      <div className="section-head"><h2 id="matrix-title">Owner matrix</h2><p>Editable role and escalation model routing. Saved to the control plane; no code changes for supported models.</p></div>
      <DataState state={matrix.state} onRetry={matrix.reload}>{(data) => <MatrixForm key={refreshKey} matrix={data} refresh={refresh} />}</DataState>
    </section>
  );
}
