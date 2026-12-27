import { Link } from "react-router-dom";
import { getApiConfig } from "../api/client";
import { DataState } from "../components/DataState";
import { useResource } from "../hooks/useResource";
import { formatMilestone, loadEpicRows } from "./epic-rows.js";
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
              {row.currentMilestone ? formatMilestone(row.currentMilestone) : "—"}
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
      {(rows) => <EpicRowsTable rows={rows} />}
    </DataState>
  );
}
