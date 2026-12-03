import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, listField } from "../api/client";
import type { AttentionItem } from "../api/types";
import { DataState } from "../components/DataState";
import { useResource } from "../hooks/useResource";
import { formatWhen } from "../lib/format";

export function ApprovalsPage() {
  const { state, reload } = useResource(() => api.getApprovals(), []);
  const [kind, setKind] = useState("all");

  const kinds = useMemo(() => {
    if (state.status !== "success") return ["all"];
    const items = listField<AttentionItem>(state.data, ["items", "approvals"]);
    return ["all", ...new Set(items.map((i) => i.kind).filter(Boolean))];
  }, [state]);

  return (
    <div className="page">
      <header className="page-head">
        <p className="page-kicker">
          <span className="route">Human gates</span>
          <span className="slash" aria-hidden="true">
            /
          </span>
          <span className="path">/v1/approvals</span>
        </p>
        <h1>Approvals</h1>
        <p>
          Attention list for plan digests, escalations, scope conflicts, and recovery.
          Approve only an authorized revision with evidence.
        </p>
      </header>

      <section className="panel" aria-labelledby="attn-title">
        <div className="section-head row">
          <h2 id="attn-title">Pending attention</h2>
          <label className="muted">
            Kind{" "}
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value)}
              aria-label="Filter approvals by kind"
            >
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
        </div>
        <DataState
          state={state}
          onRetry={reload}
          empty={
            state.status === "success" &&
            listField<AttentionItem>(state.data, ["items", "approvals"]).length === 0
          }
          emptyMessage="Nothing needs attention."
        >
          {(data) => {
            const items = listField<AttentionItem>(data, ["items", "approvals"]).filter(
              (i) =>
                (!i.status || i.status === "pending") &&
                (kind === "all" || i.kind === kind),
            );
            if (items.length === 0) {
              return (
                <div className="state-block" role="status">
                  <p className="state-title">Empty</p>
                  <p className="state-copy">Nothing needs attention.</p>
                </div>
              );
            }
            return (
              <>
              <p className="muted">
                {items.length} {items.length === 1 ? "gate" : "gates"} awaiting human sign-off
              </p>
              <ul className="attn-list">
                {items.map((item) => (
                  <li key={item.id}>
                    <p className="attn-kicker">
                      {item.kind}
                      {item.epicId ? ` · ${item.epicId}` : ""}
                      {item.digest ? ` · ${item.digest.slice(0, 12)}` : ""}
                    </p>
                    <h3 className="attn-title">{item.title}</h3>
                    {item.evidence ? <p>{item.evidence}</p> : null}
                    <p className="muted">
                      {formatWhen(item.createdAt)}
                      {item.epicId ? (
                        <>
                          {" · "}
                          <Link to={`/epics/${encodeURIComponent(item.epicId)}`}>
                            Inspect plan in Epic workspace
                          </Link>
                        </>
                      ) : null}
                    </p>
                  </li>
                ))}
              </ul>
              </>
            );
          }}
        </DataState>
      </section>
    </div>
  );
}
