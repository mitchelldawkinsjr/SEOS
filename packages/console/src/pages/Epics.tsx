import { useState, type FormEvent } from "react";
import { api } from "../api/client";
import { EPICS_SUMMARY_PATH } from "../ws1-rename/index.js";
import { EpicRows } from "../ws2-one/EpicRows";

export function EpicsPage() {
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [repo, setRepo] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  async function onCreate(e: FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    setFormError(null);
    try {
      await api.createEpic({
        title: title.trim(),
        objective: objective.trim() || undefined,
        repo: repo.trim() || undefined,
      });
      setTitle("");
      setObjective("");
      setRepo("");
      setRefreshKey((key) => key + 1);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <header className="page-head">
        <p className="page-kicker">
          <span className="route">Epics</span>
          <span className="slash" aria-hidden="true">
            /
          </span>
          <span className="path">{EPICS_SUMMARY_PATH}</span>
        </p>
        <h1>Epics</h1>
        <p>Managed epics across connected repositories.</p>
      </header>

      <section className="panel" aria-labelledby="epics-title">
        <div className="section-head">
          <h2 id="epics-title">Epics</h2>
        </div>
        <EpicRows key={refreshKey} />
      </section>

      <section className="surface-panel" aria-labelledby="create-epic">
        <div className="section-head">
          <h2 id="create-epic">Create managed epic</h2>
          <p>
            Creates a draft epic in <code className="mono">POST /v1/epics</code>. Execution waits
            for plan approval.
          </p>
        </div>
        <form className="inline-form" onSubmit={onCreate}>
          <label>
            Title
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
              maxLength={200}
              disabled={busy}
            />
          </label>
          <label className="grow">
            Objective
            <input
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              disabled={busy}
              placeholder="Optional"
            />
          </label>
          <label>
            Repository
            <input
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              disabled={busy}
              placeholder="owner/repo"
              spellCheck={false}
            />
          </label>
          <p className="muted">dry-run · $0.00</p>
          <button type="submit" className="btn btn-primary" disabled={busy || !title.trim()}>
            <span className="material-symbols-outlined" aria-hidden="true">
              add
            </span>
            {busy ? "Creating…" : "Create epic"}
          </button>
        </form>
        {formError ? (
          <p className="form-error" role="alert">
            {formError}
          </p>
        ) : null}
      </section>
    </div>
  );
}
