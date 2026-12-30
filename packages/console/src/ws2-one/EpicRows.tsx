import { useState } from "react";
import { Link } from "react-router-dom";
import { getApiConfig } from "../api/client";
import { DataState } from "../components/DataState";
import { useResource } from "../hooks/useResource";
import { loadEpicRows } from "./epic-rows.js";
import type { EpicRow } from "./epic-rows.js";
import "./one-row.css";

function statePillClass(state: string): string {
  const value = state.toLowerCase();
  if (["running", "leased", "validating"].includes(value)) return "pill pill-teal tight";
  if (value === "ready") return "pill pill-amber tight";
  if (
    value.startsWith("blocked") ||
    value === "recovery_required" ||
    value === "cancelled" ||
    value === "failed"
  ) {
    return "pill pill-danger tight";
  }
  return "pill tight";
}

/** Presentational table: one row per epic with repo, milestone, stream counts and owner waits. */
export function EpicRowsTable({ rows }: { rows: EpicRow[] }) {
  return (
    <table className="data-table epic-rows-table">
      <thead>
        <tr>
          <th scope="col" className="epic-rows-col-title">
            Epic
          </th>
          <th scope="col" className="epic-rows-col-repo">
            Repo
          </th>
          <th scope="col" className="epic-rows-col-milestone">
            Milestone
          </th>
          <th scope="col" className="epic-rows-col-streams">
            Streams
          </th>
          <th scope="col" className="epic-rows-col-attention">
            Waiting on owner
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id} className="epic-rows-row">
            <td className="epic-rows-cell epic-rows-title-cell">
              <Link className="epic-rows-title-link" to={row.workspaceHref}>
                {row.title}
              </Link>
            </td>
            <td className="epic-rows-cell epic-rows-repo-cell mono">{row.repo || "—"}</td>
            <td className="epic-rows-cell epic-rows-milestone-cell">
              {" "}
              {row.milestoneLabel}
            </td>
            <td className="epic-rows-cell epic-rows-streams-cell">
              {row.stateEntries.length ? (
                <ul className="epic-rows-token-list" aria-label="Streams by state">
                  {row.stateEntries.map(({ state, count }) => (
                    <li key={state}>
                      <span className={statePillClass(state)}>
                        {state}: {count}
                      </span>{" "}
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="muted">No streams</span>
              )}
            </td>
            <td className="epic-rows-cell epic-rows-attention-cell">
              {row.attention.length ? (
                <ul className="epic-rows-token-list" aria-label="Waiting on owner">
                  {row.attention.map((item) => (
                    <li key={item.id} className="epic-rows-attention-item">
                      <span className="pill pill-amber tight">{item.label}</span>{" "}
                      {item.detail ? (
                        <span className="epic-rows-attention-detail">{item.detail}</span>
                      ) : null}{" "}
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="muted">Nothing</span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Status filters of the Epics page; "closed" is an epic that never started. */
const FILTERS = [
  ["open", (row: EpicRow) => row.status !== "completed" && row.status !== "cancelled"],
  ["draft", (row: EpicRow) => row.status === "draft"],
  ["completed", (row: EpicRow) => row.status === "completed"],
  ["closed", (row: EpicRow) => row.status === "cancelled"],
  ["all", () => true],
] as const;

/** The rows with a status filter, opening on epics still going. */
function FilteredEpicRows({ rows }: { rows: EpicRow[] }) {
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>("open");
  const visible = rows.filter(FILTERS.find(([name]) => name === filter)![1]);
  return (
    <>
      <div className="filter-row" role="group" aria-label="Filter epics by status">
        {FILTERS.map(([name, match]) => (
          <button key={name} type="button" aria-pressed={filter === name} onClick={() => setFilter(name)}>
            status: {name} ({rows.filter(match).length})
          </button>
        ))}
      </div>
      {visible.length ? <EpicRowsTable rows={visible} /> : <p className="muted">No epics in this status.</p>}
    </>
  );
}

/** Self-fetching Epics list: drop-in replacement for the legacy epic table. */
export function EpicRows() {
  const { state, reload } = useResource(async () => {
    const rows = await loadEpicRows({ config: getApiConfig() });
    return { data: rows, fetchedAt: new Date().toISOString() };
  }, []);

  return (
    <DataState
      state={state}
      onRetry={reload}
      empty={state.status === "success" && state.data.length === 0}
      emptyMessage="No managed epics yet."
    >
      {(rows) => <FilteredEpicRows rows={rows} />}
    </DataState>
  );
}
