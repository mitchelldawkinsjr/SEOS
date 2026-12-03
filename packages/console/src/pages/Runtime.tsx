import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, listField } from "../api/client";
import { DataState } from "../components/DataState";
import { useResource } from "../hooks/useResource";
import { formatWhen } from "../lib/format";
import { cezarCockpitUrl } from "../lib/cezar";
import { launchForWorker, resolveLaunchModel } from "../lib/launchModel";

type RemoteLaunchRow = {
  id: string;
  workstreamId?: string;
  epicId?: string;
  state?: string;
  claimedBy?: string | null;
  intent?: Record<string, unknown>;
  result?: Record<string, unknown> | null;
  createdAt?: string;
  updatedAt?: string;
};

type StreamEvent = { seq: number; at?: string; kind?: string; text: string };

const isFullKind = (kind?: string) => String(kind || "").endsWith(".full");

/** Summary view hides `.full` twins; full view shows them plus lines that have no twin (status). */
function inView(e: StreamEvent, full: boolean): boolean {
  if (isFullKind(e.kind)) return full;
  return !full || e.kind === "status";
}

function attachLine(e: StreamEvent): string | null {
  const text = String(e.text || "").trim();
  if (!text) return null;
  // Older workers teed the model catalog and empty step markers. Hide those.
  if (/^(opencode\/|opencode-go\/)\S+$/.test(text)) return null;
  if (/^opencode v\d/i.test(text)) return null;
  if (
    text === "tool_use" ||
    text === "step_start · step-start" ||
    text === "step_finish · step-finish"
  ) {
    return null;
  }
  const clock = e.at ? String(e.at).slice(11, 19) : "";
  const bang = e.kind === "err" || e.kind === "err.full" ? "! " : "";
  const prefix = `${clock ? `${clock}  ` : ""}${bang}`;
  // Indent continuation lines of multi-line (full view) entries under the clock.
  return prefix + text.split("\n").join(`\n${" ".repeat(prefix.length)}`);
}

export function RuntimePage() {
  const scheduler = useResource(() => api.getSchedulerStatus(), []);
  const launches = useResource(() => api.getRemoteLaunches({ limit: 20 }), []);
  const doctor = useResource(() => api.getDoctor(), []);
  const [liveAt, setLiveAt] = useState<string | null>(null);
  const [attachId, setAttachId] = useState<string | null>(null);
  const [streamLines, setStreamLines] = useState<StreamEvent[]>([]);
  const [fullView, setFullView] = useState(false);
  const streamSeq = useRef(0);
  const streamBox = useRef<HTMLPreElement | null>(null);

  const sched =
    scheduler.state.status === "success" ||
    (scheduler.state.status === "error" && scheduler.state.data)
      ? scheduler.state.data
      : null;

  const launchRows =
    launches.state.status === "success" ||
    (launches.state.status === "error" && launches.state.data)
      ? listField<RemoteLaunchRow>(launches.state.data!, ["launches", "items"])
      : [];

  const checks =
    doctor.state.status === "success" && Array.isArray(doctor.state.data?.checks)
      ? (doctor.state.data.checks as Array<{ name: string; ok: boolean; detail?: string }>)
      : [];

  const workers = Array.isArray(sched?.workers) ? sched!.workers! : [];
  const execution = String(sched?.execution || "local");
  const autoOn = Boolean(sched?.enabled && sched?.running);
  const claimedIds = launchRows
    .filter((r) => r.state === "claimed")
    .map((r) => String(r.id));

  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      await Promise.all([
        scheduler.reload({ silent: true }),
        launches.reload({ silent: true }),
        doctor.reload({ silent: true }),
      ]);
      if (!cancelled) setLiveAt(new Date().toISOString());
    };
    const id = window.setInterval(() => {
      void tick();
    }, 8_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [scheduler.reload, launches.reload, doctor.reload]);

  // Prefer a live claimed launch for the attach panel.
  useEffect(() => {
    if (attachId && claimedIds.includes(attachId)) return;
    const next = claimedIds[0] || null;
    if (next !== attachId) setAttachId(next);
  }, [attachId, claimedIds.join("|")]);

  useEffect(() => {
    if (!attachId) {
      setStreamLines([]);
      streamSeq.current = 0;
      return;
    }
    let cancelled = false;
    streamSeq.current = 0;
    setStreamLines([]);
    const pull = async () => {
      try {
        const res = await api.getRemoteLaunchEvents(attachId, {
          after: streamSeq.current,
          limit: 200,
        });
        if (cancelled) return;
        const payload = res.data;
        const evs = Array.isArray(payload.events) ? payload.events : [];
        if (evs.length) {
          setStreamLines((prev) => [...prev, ...evs].slice(-1200));
          const maxSeq = Math.max(
            streamSeq.current,
            ...evs.map((e: StreamEvent) => Number(e.seq) || 0),
            Number(payload.lastSeq) || 0,
          );
          streamSeq.current = maxSeq;
        }
      } catch {
        /* keep last lines */
      }
    };
    void pull();
    const id = window.setInterval(() => {
      void pull();
    }, 2_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [attachId]);

  // Launches from older workers have no `.full` twins: show their lines in either view.
  const hasFull = streamLines.some((e) => isFullKind(e.kind));
  const visibleLines = hasFull ? streamLines.filter((e) => inView(e, fullView)) : streamLines;

  useEffect(() => {
    const el = streamBox.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [streamLines, fullView]);

  return (
    <div className="page runtime-live">
      <header className="page-head row">
        <div>
          <p className="page-kicker">
            <span className="route">Runtime</span>
            <span className="slash" aria-hidden="true">
              /
            </span>
            <span className="path">/v1/scheduler/status</span>
          </p>
          <h1>Live execution</h1>
          <p>
            VPS orchestration pulse — auto-tick, remote Mac workers, launch queue, and live
            CLI attach from worker tees. Polls quietly without remounting panels.
          </p>
        </div>
        <div className="hero-actions">
          <span className="live-pulse" role="status" title="Background poll">
            <span className="dot-live" aria-hidden="true" />
            {liveAt ? `Updated ${formatWhen(liveAt)}` : "Live"}
          </span>
          <Link className="btn btn-secondary" to="/portfolio">
            Portfolio
          </Link>
          <a
            className="btn btn-secondary"
            href={cezarCockpitUrl()}
            target="_blank"
            rel="noopener noreferrer"
            title="Private Cezar cockpit — SSH tunnel: ssh -L 4321:127.0.0.1:4321 root@82.25.91.63"
          >
            Cezar
          </a>
        </div>
      </header>

      <section className="panel" aria-labelledby="pulse-title">
        <div className="section-head">
          <h2 id="pulse-title">Scheduler pulse</h2>
          <p>Control plane admission loop and execution target.</p>
        </div>
        <DataState state={scheduler.state} onRetry={scheduler.reload}>
          {() => (
            <dl className="metric-strip" aria-label="Scheduler metrics">
              <div>
                <dt>Auto-tick</dt>
                <dd>
                  <span className={autoOn ? "pill pill-teal" : "pill pill-amber"}>
                    {autoOn ? "on" : "off"}
                  </span>
                </dd>
              </div>
              <div>
                <dt>Interval</dt>
                <dd className="mono">
                  {Math.round((sched?.intervalMs || 0) / 1000) || "—"}s
                </dd>
              </div>
              <div>
                <dt>Execution</dt>
                <dd>
                  <span
                    className={
                      execution === "remote" ? "pill pill-teal" : "pill pill-amber"
                    }
                  >
                    {execution}
                  </span>
                </dd>
              </div>
              <div>
                <dt>Last tick</dt>
                <dd>
                  {sched?.last?.at ? formatWhen(sched.last.at) : "—"}
                  {sched?.last ? (
                    <span className="muted">
                      {" "}
                      · launched {sched.last.launched ?? 0} · deferred{" "}
                      {sched.last.deferred ?? 0}
                      {sched.last.error ? ` · ${sched.last.error}` : ""}
                    </span>
                  ) : null}
                </dd>
              </div>
            </dl>
          )}
        </DataState>
      </section>

      <section className="panel" aria-labelledby="workers-title">
        <div className="section-head">
          <h2 id="workers-title">Workers</h2>
          <p>Attached Mac/Linux runners for remote launches.</p>
        </div>
        {workers.length === 0 ? (
          <p className="muted">
            No workers registered. Start{" "}
            <code className="mono">scripts/start-mac-worker-v2.sh</code> on your Mac.
          </p>
        ) : (
          <div className="worker-grid">
            {workers.map((w) => {
              const launch = launchForWorker(String(w.id), launchRows);
              const modelInfo = resolveLaunchModel(launch);
              const wsKey =
                launch?.intent && typeof launch.intent === "object"
                  ? String(
                      (launch.intent as { workstreamKey?: string }).workstreamKey ||
                        launch.workstreamId ||
                        "",
                    )
                  : "";
              return (
              <article
                key={w.id}
                className={`worker-card ${w.healthy ? "ok" : "stale"}`}
              >
                <header>
                  <h3 className="mono">{w.id}</h3>
                  <span className={w.healthy ? "pill pill-teal tight" : "pill pill-danger tight"}>
                    {w.healthy ? (w.busy ? "busy" : "idle") : "stale"}
                  </span>
                </header>
                <p className="muted">
                  last seen {formatWhen(w.lastSeenAt)}
                  {Array.isArray(w.capabilities) && w.capabilities.length
                    ? ` · ${w.capabilities.slice(0, 4).join(", ")}`
                    : ""}
                </p>
                {modelInfo.model || wsKey ? (
                  <p className="worker-model">
                    {modelInfo.model ? (
                      <>
                        <span className="muted">
                          {modelInfo.source === "result" ? "model " : "selected "}
                        </span>
                        <span className="mono" title={modelInfo.selected || undefined}>
                          {modelInfo.model}
                        </span>
                      </>
                    ) : null}
                    {modelInfo.model && wsKey ? " · " : null}
                    {wsKey ? (
                      <>
                        <span className="muted">ws </span>
                        <span className="mono">{wsKey}</span>
                      </>
                    ) : null}
                  </p>
                ) : null}
                <footer className="hero-actions tight">
                  {launch?.id && launch.state === "claimed" ? (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setAttachId(String(launch.id))}
                    >
                      Attach
                    </button>
                  ) : null}
                </footer>
              </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="panel" aria-labelledby="attach-title">
        <div className="section-head">
          <h2 id="attach-title">Attach</h2>
          <p>
            What this session is doing: assistant text, the tool it just ran, and whether the
            step is still calling tools or finished.
          </p>
        </div>
        <div className="attach-toolbar">
          <label className="muted" htmlFor="attach-launch">
            Launch
          </label>
          <select
            id="attach-launch"
            className="mono"
            value={attachId || ""}
            onChange={(e) => setAttachId(e.target.value || null)}
          >
            <option value="">—</option>
            {launchRows
              .filter((r) => r.state === "claimed" || r.state === "done" || r.state === "failed")
              .slice(0, 15)
              .map((r) => {
                const key = String(
                  (r.intent as { workstreamKey?: string } | undefined)?.workstreamKey ||
                    r.workstreamId ||
                    "",
                );
                return (
                  <option key={r.id} value={r.id}>
                    {r.state} · {key || r.id.slice(0, 12)} · {r.claimedBy || "?"}
                  </option>
                );
              })}
          </select>
          <label className="attach-full-toggle">
            <input
              type="checkbox"
              checked={fullView}
              onChange={(e) => setFullView(e.target.checked)}
            />
            Full output
          </label>
          <span className="muted">
            {visibleLines.length ? `${visibleLines.length} lines` : "no lines yet"}
          </span>
        </div>
        <pre className="attach-stream" ref={streamBox} aria-live="polite">
          {visibleLines.length
            ? visibleLines.map(attachLine).filter(Boolean).join("\n") ||
              "No session text yet — waiting for the model to speak or call a tool."
            : attachId
              ? "Waiting for the session to speak or call a tool…"
              : "No claimed launch to attach."}
        </pre>
      </section>

      <section className="panel" aria-labelledby="queue-title">
        <div className="section-head">
          <h2 id="queue-title">Remote launch queue</h2>
          <p>Recent claim → Mac CLI → bind cycle.</p>
        </div>
        <DataState
          state={launches.state}
          onRetry={launches.reload}
          empty={launches.state.status === "success" && launchRows.length === 0}
          emptyMessage="No remote launches yet."
        >
          {() => (
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Launch</th>
                  <th scope="col">State</th>
                  <th scope="col">Model</th>
                  <th scope="col">Workstream</th>
                  <th scope="col">Worker</th>
                  <th scope="col">When</th>
                  <th scope="col">It</th>
                </tr>
              </thead>
              <tbody>
                {launchRows.map((row) => {
                  const intent = (row.intent || {}) as Record<string, unknown>;
                  const key = String(intent.workstreamKey || row.workstreamId || "—");
                  const modelInfo = resolveLaunchModel(row);
                  return (
                    <tr key={row.id}>
                      <td className="mono">{String(row.id).slice(0, 18)}</td>
                      <td>
                        <span
                          className={
                            row.state === "done"
                              ? "pill pill-teal tight"
                              : row.state === "failed"
                                ? "pill pill-danger tight"
                                : row.state === "claimed"
                                  ? "pill pill-amber tight"
                                  : "pill tight"
                          }
                        >
                          {row.state}
                        </span>
                      </td>
                      <td>
                        {modelInfo.model ? (
                          <span
                            className="mono"
                            title={
                              modelInfo.source === "result" && modelInfo.selected
                                ? `selected ${modelInfo.selected}`
                                : modelInfo.source === "intent"
                                  ? "matrix selection (not bound yet)"
                                  : undefined
                            }
                          >
                            {modelInfo.model}
                            {modelInfo.source === "intent" ? (
                              <span className="muted"> · selected</span>
                            ) : null}
                          </span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td>
                        <span className="mono">{key}</span>
                        {row.epicId ? (
                          <>
                            {" · "}
                            <Link to={`/epics/${encodeURIComponent(String(row.epicId))}`}>
                              epic
                            </Link>
                          </>
                        ) : null}
                      </td>
                      <td className="mono">{row.claimedBy || "—"}</td>
                      <td>{formatWhen(row.updatedAt || row.createdAt)}</td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => setAttachId(String(row.id))}
                        >
                          Attach
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </DataState>
      </section>

      <section className="panel" aria-labelledby="doctor-title">
        <div className="section-head">
          <h2 id="doctor-title">Doctor</h2>
          <p>Fail-closed checks for live path.</p>
        </div>
        <DataState state={doctor.state} onRetry={doctor.reload}>
          {() => (
            <ul className="doctor-grid">
              {checks.map((c) => (
                <li key={c.name} className={c.ok ? "ok" : "bad"}>
                  <span className={c.ok ? "pill pill-teal tight" : "pill pill-danger tight"}>
                    {c.ok ? "ok" : "fail"}
                  </span>
                  <strong className="mono">{c.name}</strong>
                  <span className="muted">{c.detail || ""}</span>
                </li>
              ))}
            </ul>
          )}
        </DataState>
      </section>
    </div>
  );
}
