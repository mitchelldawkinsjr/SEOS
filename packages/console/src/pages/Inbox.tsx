import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, listField } from "../api/client";
import type { EpicSummary, TimelineEvent } from "../api/types";
import { DataState } from "../components/DataState";
import { useResource } from "../hooks/useResource";
import { formatWhen } from "../lib/format";

const TYPES = [
  "all",
  "handoff",
  "question",
  "blocker",
  "review_verdict",
  "route_changed",
  "progress",
] as const;

export function InboxPage() {
  const epicsOverview = useResource(() => api.getEpicsOverview(), []);
  const [typeFilter, setTypeFilter] = useState<(typeof TYPES)[number]>("all");
  const [selectedEpic, setSelectedEpic] = useState<string>("");

  const epics = useMemo(() => {
    if (epicsOverview.state.status !== "success") return [];
    return listField<EpicSummary>(epicsOverview.state.data, ["epics", "items"]);
  }, [epicsOverview.state]);

  const epicId = selectedEpic || epics[0]?.id || "";
  const timeline = useResource(
    () => (epicId ? api.getEpicTimeline(epicId) : Promise.resolve({ data: { events: [] }, fetchedAt: new Date().toISOString() })),
    [epicId],
  );

  return (
    <div className="page">
      <header className="page-head">
        <p className="page-kicker">
          <span className="route">Inbox</span>
          <span className="slash" aria-hidden="true">
            /
          </span>
          <span className="path">/v1/messages</span>
        </p>
        <h1>Inbox</h1>
        <p>Durable epic events and handoffs — filter by type; ACK is available via API.</p>
      </header>

      <section className="panel">
        <div className="section-head row">
          <div>
            <h2 id="inbox-title">Event stream</h2>
            <p>Source: epic timeline (mock-safe).</p>
          </div>
          <div className="hero-actions tight">
            <label className="muted">
              Epic{" "}
              <select
                value={epicId}
                onChange={(e) => setSelectedEpic(e.target.value)}
                aria-label="Filter by epic"
              >
                {epics.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.title}
                  </option>
                ))}
              </select>
            </label>
            <label className="muted">
              Type{" "}
              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value as (typeof TYPES)[number])}
                aria-label="Filter by event type"
              >
                {TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>

        <DataState state={epicsOverview.state} onRetry={epicsOverview.reload}>
          {() =>
            !epicId ? (
              <p className="muted">No epics yet.</p>
            ) : (
              <DataState state={timeline.state} onRetry={timeline.reload}>
                {(data) => {
                  const events = listField<TimelineEvent>(data, ["events", "items"]).filter(
                    (ev) => typeFilter === "all" || ev.type === typeFilter,
                  );
                  if (events.length === 0) {
                    return <p className="muted">No events for this filter.</p>;
                  }
                  return (
                    <ul className="attn-list">
                      {events
                        .slice()
                        .reverse()
                        .map((ev) => (
                          <li key={ev.id}>
                            <div className="attn-head">
                              <span className="pill">{ev.type}</span>
                              <strong>{ev.summary || ev.type}</strong>
                            </div>
                            <p className="muted">
                              {formatWhen(ev.at)}
                              {epicId ? (
                                <>
                                  {" · "}
                                  <Link to={`/epics/${encodeURIComponent(epicId)}`}>
                                    Open epic
                                  </Link>
                                </>
                              ) : null}
                            </p>
                          </li>
                        ))}
                    </ul>
                  );
                }}
              </DataState>
            )
          }
        </DataState>
      </section>
    </div>
  );
}
