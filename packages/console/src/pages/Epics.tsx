import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { api, listField } from "../api/client";
import { DataState } from "../components/DataState";
import { MoneyCell } from "../components/MoneyCell";
import { useResource } from "../hooks/useResource";
import { formatWhen } from "../lib/format";
import type { EpicSummary } from "../api/types";
import { EPICS_SUMMARY_PATH } from "../ws1-rename/index.js";

export function EpicsPage() {
  const { state, reload } = useResource(() => api.getEpicsOverview(), []);
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [repo, setRepo] = useState("");
  const [filter, setFilter] = useState<"open" | "all" | "awaiting" | "draft" | "completed">("open");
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
      await reload();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function rows(data: { epics?: EpicSummary[]; items?: EpicSummary[] }) {
    return listField<EpicSummary>(data, ["epics", "items"]);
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
        <DataState
          state={state}
          onRetry={reload}
          empty={state.status === "success" && rows(state.data).length === 0}
          emptyMessage="No managed epics yet. Create one below."
        >
          {(data) => {
            const all = rows(data);
            const awaiting = all.filter((epic) => epic.awaitingApproval);
            const drafts = all.filter((epic) => epic.status === "draft");
            const completed = all.filter((epic) => epic.status === "completed");
            const open = all.filter((epic) => epic.status !== "completed" && epic.status !== "cancelled");
            const visible = { open, all, awaiting, draft: drafts, completed }[filter];
            return (
            <>
            <div className="filter-row" role="group" aria-label="Filter epics by status">
              <button type="button" aria-pressed={filter === "open"} onClick={() => setFilter("open")}>
                status: open ({open.length})
              </button>
              <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
                status: all ({all.length})
              </button>
              <button
                type="button"
                aria-pressed={filter === "awaiting"}
                onClick={() => setFilter("awaiting")}
              >
                status: awaiting_gate ({awaiting.length})
              </button>
              <button type="button" aria-pressed={filter === "draft"} onClick={() => setFilter("draft")}>
                status: draft ({drafts.length})
              </button>
              <button
                type="button"
                aria-pressed={filter === "completed"}
                onClick={() => setFilter("completed")}
              >
                status: completed ({completed.length})
              </button>
            </div>
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Epic</th>
                  <th scope="col">Status</th>
                  <th scope="col">Repo</th>
                  <th scope="col">Budget</th>
                  <th scope="col">Actual</th>
                  <th scope="col">Updated</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((epic) => (
                  <tr key={epic.id}>
                    <td>
                      <Link to={`/epics/${encodeURIComponent(epic.id)}`}>{epic.title}</Link>
                      <span className="epic-id mono">{epic.id}</span>
                      {epic.awaitingApproval ? (
                        <span className="pill pill-amber tight">approval</span>
                      ) : null}
                      {epic.blocked ? (
                        <span className="pill pill-danger tight">blocked</span>
                      ) : null}
                    </td>
                    <td>
                      <span className="status-text">{epic.status}</span>
                    </td>
                    <td className="mono">{epic.repo || "—"}</td>
                    <td>
                      <MoneyCell micros={epic.budgetMicros} />
                    </td>
                    <td>
                      <MoneyCell micros={epic.actualCostMicros} />
                      {epic.estimatedCostMicros != null && epic.actualCostMicros == null ? (
                        <>
                          {" "}
                          <MoneyCell micros={epic.estimatedCostMicros} estimated />
                        </>
                      ) : null}
                    </td>
                    <td>{formatWhen(epic.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {visible.length === 0 ? (
              <p className="muted">No epics in this status.</p>
            ) : null}
            </>
            );
          }}
        </DataState>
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
