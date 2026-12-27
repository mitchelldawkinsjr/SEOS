import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { PlaneDiscovered, PlanePreview, PlaneRun, PlaneSchedule, PlaneStatus } from "../api/client";
import { DataState } from "../components/DataState";
import { useResource } from "../hooks/useResource";
import { formatWhen } from "../lib/format";

function counts(run: PlaneRun | null) {
  if (!run?.counts) return run?.status === "running" ? "running…" : "—";
  const c = run.counts;
  return `+${c.created} ~${c.updated} =${c.unchanged}${c.failed ? ` ✗${c.failed}` : ""}`;
}

/** Settings → Integrations → Plane. One-way SEOS epics and GitHub issues → Plane; credentials live on the server only. */
export function PlaneIntegrationPage() {
  const { state, reload } = useResource(() => api.getPlane(), []);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const running = state.status === "success" && state.data.runs.some((r) => r.status === "running");

  // Poll while a run is in progress.
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void reload({ silent: true }), 3000);
    return () => clearInterval(t);
  }, [running, reload]);

  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      setMsg(`${label}: done`);
    } catch (e) {
      setMsg(`${label}: ${(e as Error).message}`);
    } finally {
      setBusy(false);
      void reload({ silent: true });
    }
  };

  return (
    <div className="page">
      <header className="page-head">
        <p className="page-kicker">
          <span className="route">Settings / Integrations</span>
          <span className="slash" aria-hidden="true">/</span>
          <span className="path">/v1/integrations/plane</span>
        </p>
        <h1>Plane</h1>
        <p>
          One-way copy of selected repos' SEOS epics and GitHub issues into Plane projects. Nothing is written to GitHub and
          nothing is deleted
          in Plane. Pausing or disabling keeps everything already imported.
        </p>
      </header>
      {msg ? <p className="muted" role="status">{msg}</p> : null}
      <DataState state={state} onRetry={reload}>
        {(data: PlaneStatus) => (
          <>
            <Connection data={data} busy={busy} act={act} />
            {data.configured ? (
              <>
                <Repos data={data} busy={busy} act={act} />
                <AddRepo data={data} busy={busy} act={act} />
                <section className="panel" aria-labelledby="plane-sched">
                  <h2 id="plane-sched">Schedule</h2>
                  <p className="muted">
                    For enrolled, unpaused repos. Each run rereads everything and writes only differences.
                  </p>
                  <Schedule kind="epics" title="SEOS epics" s={data.epicSchedule} busy={busy} act={act} />
                  <Schedule kind="issues" title="GitHub issues" s={data.schedule} busy={busy} act={act} />
                </section>
                <History runs={data.runs} />
              </>
            ) : null}
          </>
        )}
      </DataState>
    </div>
  );
}

type Props = { data: PlaneStatus; busy: boolean; act: (label: string, fn: () => Promise<unknown>) => Promise<void> };

function Connection({ data, busy, act }: Props) {
  const [result, setResult] = useState<string | null>(null);
  return (
    <section className="panel" aria-labelledby="plane-conn">
      <div className="section-head row">
        <h2 id="plane-conn">Connection</h2>
        <button
          className="btn btn-secondary"
          disabled={busy || !data.configured}
          onClick={() =>
            void act("Test connection", async () => {
              const { data: r } = await api.testPlane();
              setResult(`GitHub as ${r.github} · workspace ${r.workspace} · ${r.projects} projects visible`);
            })
          }
        >
          Test connection
        </button>
      </div>
      {data.configured ? (
        <p>
          {data.baseUrl.includes("api.plane.so") ? "Plane Cloud" : "Self-hosted"} · <code>{data.baseUrl}</code> · workspace{" "}
          <code>{data.workspace}</code> · API key set on the server (never shown)
        </p>
      ) : (
        <p>
          Not configured. Set <code>PLANE_API_KEY</code>, <code>PLANE_WORKSPACE_SLUG</code>, optional{" "}
          <code>PLANE_API_BASE_URL</code> (https), and a read-only <code>GITHUB_TOKEN</code> in the control plane's
          environment, then restart it. Keys are never entered or stored in the browser.
        </p>
      )}
      {result ? <p className="muted">{result}</p> : null}
    </section>
  );
}

function Repos({ data, busy, act }: Props) {
  return (
    <section className="panel" aria-labelledby="plane-repos">
      <div className="section-head row">
        <h2 id="plane-repos">Enrolled repositories</h2>
        {data.repos.length ? (
          <button className="btn btn-secondary" disabled={busy} onClick={() => void act("Pause all", () => api.pausePlane({ all: true }, true))}>
            Pause all
          </button>
        ) : null}
      </div>
      {data.repos.length === 0 ? (
        <p className="muted">No repositories enrolled. Add one below; nothing is imported until you do.</p>
      ) : (
        <table className="data-table">
          <thead>
            <tr>
              <th>Repository</th>
              <th>Plane project</th>
              <th>Last success</th>
              <th>Last run</th>
              <th>Bodies</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.repos.map((r) => {
              const isRunning = r.lastRun?.status === "running";
              return (
                <tr key={r.repo}>
                  <td>
                    {r.repo}
                    {r.paused ? <span className="muted"> · paused</span> : null}
                  </td>
                  <td>{r.url ? <a href={r.url} target="_blank" rel="noreferrer">{r.identifier || "open"}</a> : "—"}</td>
                  <td>{formatWhen(r.lastSuccessAt)}</td>
                  <td title={[...(r.lastRun?.errors || []), ...(r.lastRun?.warnings || [])].join("\n")}>
                    {r.lastRun ? `${r.lastRun.kind} · ${r.lastRun.status} · ${counts(r.lastRun)}` : "never"}
                    {r.lastRun?.warnings.length ? ` · ${r.lastRun.warnings.length} warnings` : ""}
                  </td>
                  <td>{r.includeBodies ? "on" : "off"}</td>
                  <td>
                    <button className="btn btn-primary" disabled={busy || isRunning} onClick={() => void act(`Sync epics of ${r.repo}`, () => api.syncPlaneEpics(r.repo))}>
                      Sync epics
                    </button>{" "}
                    <button className="btn btn-secondary" disabled={busy || isRunning} onClick={() => void act(`Import issues of ${r.repo}`, () => api.syncPlane(r.repo))}>
                      Import issues
                    </button>{" "}
                    <button className="btn btn-secondary" disabled={busy} onClick={() => void act(r.paused ? "Resume" : "Pause", () => api.pausePlane({ repo: r.repo }, !r.paused))}>
                      {r.paused ? "Resume" : "Pause"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

function AddRepo({ data, busy, act }: Props) {
  const [owner, setOwner] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [found, setFound] = useState<PlaneDiscovered[] | null>(null);
  const [repo, setRepo] = useState("");
  const [bodies, setBodies] = useState(false);
  const [identifier, setIdentifier] = useState("");
  const [preview, setPreview] = useState<PlanePreview | null>(null);
  const [consent, setConsent] = useState(false);
  const chosen = found?.find((f) => f.repo === repo);
  const reset = (next: string) => (setRepo(next), setPreview(null), setConsent(false));

  return (
    <section className="panel" aria-labelledby="plane-add">
      <h2 id="plane-add">Add a repository</h2>
      <p className="muted">Discovery only lists; repos are never enrolled automatically. Forks and archived repos are hidden by default.</p>
      <div className="row">
        <label>
          GitHub owner{" "}
          <input value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="login or org" />
        </label>{" "}
        <button
          className="btn btn-secondary"
          disabled={busy || !owner}
          onClick={() => void act("Discover", async () => setFound((await api.discoverPlane(owner)).data.repos))}
        >
          Discover
        </button>{" "}
        <label className="muted">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> show forks/archived
        </label>
      </div>
      {found ? (
        <label>
          Repository{" "}
          <select value={repo} onChange={(e) => reset(e.target.value)}>
            <option value="">Select…</option>
            {found
              .filter((f) => showAll || (!f.fork && !f.archived))
              .map((f) => (
                <option key={f.repo} value={f.repo} disabled={f.enrolled}>
                  {f.repo} ({[f.private ? "private" : "public", f.fork && "fork", f.archived && "archived", `${f.openIssuesAndPrs} open issues+PRs`, f.enrolled && "enrolled"].filter(Boolean).join(", ")})
                </option>
              ))}
          </select>
        </label>
      ) : null}
      {repo ? (
        <>
          <p>
            <label>
              <input type="checkbox" checked={bodies} onChange={(e) => (setBodies(e.target.checked), setPreview(null))} /> Export issue bodies
              (off: title and GitHub link only). Bodies can contain confidential material.
            </label>
          </p>
          <p>
            <label>
              Plane identifier (optional){" "}
              <input value={identifier} onChange={(e) => (setIdentifier(e.target.value.toUpperCase()), setPreview(null))} placeholder="auto" maxLength={12} />
            </label>
          </p>
          <button
            className="btn btn-secondary"
            disabled={busy}
            onClick={() => void act("Preview", async () => setPreview((await api.previewPlane(repo, bodies, identifier || undefined)).data))}
          >
            Preview import (no writes)
          </button>
        </>
      ) : null}
      {preview ? (
        <div>
          <p>
            <strong>{preview.repo}</strong> → Plane project <code>{preview.identifier}</code> ({preview.targetVisibility}) in workspace{" "}
            <code>{data.workspace}</code>: would create {preview.counts.created}, update {preview.counts.updated}, leave{" "}
            {preview.counts.unchanged} unchanged{preview.counts.skipped ? `, plus ${preview.counts.skipped} items once the project exists` : ""}.
          </p>
          {preview.warnings.map((w) => <p key={w} className="muted">warning: {w}</p>)}
          {chosen?.private || preview.private ? <p>This is a private repository: its issue titles and label names will be copied to Plane.</p> : null}
          <label>
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> I confirm exporting{" "}
            {bodies ? "titles, bodies" : "titles"}, labels and milestones of {repo} to Plane workspace {data.workspace}.
          </label>
          <p>
            <button
              className="btn btn-primary"
              disabled={busy || !consent}
              onClick={() =>
                void act("Enroll", async () => {
                  await api.enrollPlane(repo, bodies, identifier || undefined);
                  reset("");
                })
              }
            >
              Enroll {repo}
            </button>{" "}
            <span className="muted">Enrolling does not import yet; use Sync epics or Import issues in the table above.</span>
          </p>
        </div>
      ) : null}
    </section>
  );
}

type ScheduleProps = Omit<Props, "data"> & { kind: PlaneRun["kind"]; title: string; s: PlaneSchedule };

function Schedule({ kind, title, s, busy, act }: ScheduleProps) {
  const [minutes, setMinutes] = useState(s.intervalMin);
  return (
    <div role="group" aria-label={`${title} schedule`}>
      <p>
        <strong>{title}:</strong> {s.enabled ? `on, every ${s.intervalMin} min.` : "off, runs only when you press the button above."} Last
        tick: {formatWhen(s.lastTickAt)}.
      </p>
      <label>
        Every{" "}
        <input type="number" min={5} max={1440} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} style={{ width: "5em" }} /> minutes
      </label>{" "}
      <button className="btn btn-secondary" disabled={busy} onClick={() => void act(`${title} schedule`, () => api.setPlaneSchedule(kind, s.enabled, minutes))}>
        Save cadence
      </button>{" "}
      <button className="btn btn-primary" disabled={busy} onClick={() => void act(`${title} schedule ${s.enabled ? "off" : "on"}`, () => api.setPlaneSchedule(kind, !s.enabled, minutes))}>
        {s.enabled ? "Turn off" : "Turn on"}
      </button>
    </div>
  );
}

function History({ runs }: { runs: PlaneRun[] }) {
  return (
    <section className="panel" aria-labelledby="plane-hist">
      <h2 id="plane-hist">Run history</h2>
      {runs.length === 0 ? (
        <p className="muted">No runs yet.</p>
      ) : (
        <table className="data-table">
          <thead>
            <tr>
              <th>Started</th>
              <th>Repository</th>
              <th>What</th>
              <th>Trigger</th>
              <th>Status</th>
              <th>Changes</th>
              <th>Errors / warnings</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id}>
                <td>{formatWhen(r.startedAt)}</td>
                <td>{r.repo}</td>
                <td>{r.kind}</td>
                <td>{r.trigger}</td>
                <td>{r.status}</td>
                <td>{counts(r)}</td>
                <td>
                  {[...r.errors, ...r.warnings].slice(0, 3).map((e) => (
                    <div key={e} className="muted">{e}</div>
                  ))}
                  {r.errors.length + r.warnings.length > 3 ? <div className="muted">+{r.errors.length + r.warnings.length - 3} more</div> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
