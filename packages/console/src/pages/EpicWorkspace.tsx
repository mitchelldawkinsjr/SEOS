import { Fragment, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, listField } from "../api/client";
import type { TimelineEvent, Workstream } from "../api/types";
import { AttachLightbox } from "../components/AttachLightbox";
import { DataState } from "../components/DataState";
import { EpicCompletion } from "../components/EpicCompletion";
import { MoneyCell } from "../components/MoneyCell";
import { MilestonePanel } from "../components/MilestonePanel";
import { ScopeEditor } from "../components/ScopeEditor";
import { ScopeRequestNotes } from "../components/ScopeRequestNotes";
import { withScopeWarning } from "../lib/scopeWarning";
import { WorkstreamDag } from "../components/WorkstreamDag";
import { RestoreButton } from "../ws2-restore/RestoreButton";
import { useResource } from "../hooks/useResource";
import { formatWhen } from "../lib/format";
import { cezarCockpitUrl, cezarRunUrl } from "../lib/cezar";
import { launchForWorkstream, resolveLaunchModel } from "../lib/launchModel";
import {
  formatSchedulerTickNote,
  summarizeWorkstreamPosture,
  workstreamStateLabel,
  workstreamStatePill,
} from "../lib/schedulerTick";

function currentWorkstreams(
  data: { workstreams?: Workstream[]; items?: Workstream[] } | undefined,
  epicId: string,
): Workstream[] {
  if (!data) return [];
  return listField<Workstream>(data, ["workstreams", "items"]).filter(
    (w) => !w.epicId || w.epicId === epicId,
  );
}

const TIMELINE_LIMIT = 50;

type AttachLaunch = {
  id: string;
  workstreamId?: string;
  state?: string;
  claimedBy?: string | null;
  intent?: Record<string, unknown>;
  result?: Record<string, unknown> | null;
  updatedAt?: string;
  createdAt?: string;
};

export function EpicWorkspacePage() {
  const { id = "" } = useParams();
  const epicId = decodeURIComponent(id);

  const epic = useResource(() => api.getEpic(epicId), [epicId]);
  const timeline = useResource(() => api.getEpicTimeline(epicId), [epicId]);
  const [showAllEvents, setShowAllEvents] = useState(false);
  const workstreams = useResource(() => api.getWorkstreams(epicId), [epicId]);
  const scheduler = useResource(() => api.getSchedulerStatus(), []);
  const scopeLocks = useResource(() => api.getScopeLocks(epicId), [epicId]);
  const needsYou = useResource(() => api.getNeedsYou(), [epicId]);
  const waiting = needsYou.state.status === "success" ? needsYou.state.data.items : [];
  const [scopeOpen, setScopeOpen] = useState<string | null>(null);
  const [attachWs, setAttachWs] = useState<Workstream | null>(null);
  const [attachLaunches, setAttachLaunches] = useState<AttachLaunch[]>([]);

  // The selected stream's own launches; re-checked while open so a new run takes over the view.
  useEffect(() => {
    if (!attachWs) {
      setAttachLaunches([]);
      return;
    }
    let cancelled = false;
    const pull = async () => {
      try {
        const res = await api.getRemoteLaunches({ workstreamId: attachWs.id, limit: 20 });
        if (!cancelled) setAttachLaunches(listField<AttachLaunch>(res.data, ["launches", "items"]));
      } catch {
        /* keep the last list */
      }
    };
    void pull();
    const id = window.setInterval(() => void pull(), 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [attachWs?.id]);

  const attachLaunch = attachWs ? launchForWorkstream(attachWs, attachLaunches) : undefined;
  const attachModel = (() => {
    const fromLaunch = resolveLaunchModel(attachLaunch);
    if (fromLaunch.model) return fromLaunch;
    const short = String(attachWs?.checkpoint?.model || "").trim().split("/").pop() || "";
    return short ? { model: short, selected: null, actual: short, source: "result" as const } : fromLaunch;
  })();

  const [actionError, setActionError] = useState<string | null>(null);
  const [tickNote, setTickNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<"plan" | "approve" | "tick" | string | null>(null);

  const autoStatus =
    scheduler.state.status === "success" ||
    (scheduler.state.status === "error" && scheduler.state.data)
      ? scheduler.state.data
      : null;
  const autoOn = Boolean(autoStatus?.enabled && autoStatus?.running);

  // Keep epic execution view fresh while control-plane auto-tick runs.
  useEffect(() => {
    if (!autoOn || busy) return;
    const ms = Math.max(5_000, Number(autoStatus?.intervalMs) || 15_000);
    const id = window.setInterval(() => {
      void Promise.all([
        workstreams.reload({ silent: true }),
        timeline.reload({ silent: true }),
        scheduler.reload({ silent: true }),
      ]);
    }, ms);
    return () => window.clearInterval(id);
  }, [
    autoOn,
    autoStatus?.intervalMs,
    busy,
    workstreams.reload,
    timeline.reload,
    scheduler.reload,
  ]);

  const plan = useMemo(() => {
    if (epic.state.status !== "success" && !(epic.state.status === "error" && epic.state.data)) {
      return null;
    }
    const data = epic.state.status === "success" ? epic.state.data : epic.state.data!;
    return data.plan || data.planRevision || null;
  }, [epic.state]);

  const completed = epic.state.status !== "idle" && ["completed", "cancelled"].includes(epic.state.data?.status || "");

  const wsRows = useMemo(() => {
    const data =
      workstreams.state.status === "success" ||
      (workstreams.state.status === "error" && workstreams.state.data) ||
      (workstreams.state.status === "loading" && workstreams.state.data)
        ? workstreams.state.data
        : undefined;
    return currentWorkstreams(data, epicId);
  }, [workstreams.state, epicId]);
  const posture = useMemo(() => summarizeWorkstreamPosture(wsRows), [wsRows]);

  const epicDeps = useMemo(() => {
    if (epic.state.status !== "success" && !(epic.state.status === "error" && epic.state.data)) {
      return [];
    }
    const data = epic.state.status === "success" ? epic.state.data : epic.state.data!;
    return data.dependencies || [];
  }, [epic.state]);

  const activeExec = useMemo(() => {
    return wsRows.find((w) =>
      ["running", "leased", "validating"].includes(String(w.status || "")),
    );
  }, [wsRows]);

  async function runPlan() {
    setBusy("plan");
    setActionError(null);
    try {
      // Empty body → next incomplete milestone (M1 after M0, etc.).
      await api.planEpic(epicId, {});
      await Promise.all([epic.reload(), timeline.reload(), workstreams.reload()]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function runSchedulerTick() {
    setBusy("tick");
    setActionError(null);
    setTickNote(null);
    try {
      const res = await api.schedulerTick();
      await Promise.all([epic.reload(), timeline.reload(), workstreams.reload()]);
      const refreshed = await api.getWorkstreams(epicId);
      const rows = listField<Workstream>(refreshed.data, ["workstreams", "items"]).filter(
        (w) => !w.epicId || w.epicId === epicId,
      );
      setTickNote(formatSchedulerTickNote(res.data, rows));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function runApprove() {
    const digest = plan?.digest;
    if (!digest) {
      setActionError("No plan digest to approve.");
      return;
    }
    const ok = window.confirm(
      `Approve plan digest ${digest.slice(0, 12)}…? This authorizes managed execution for this revision.`,
    );
    if (!ok) return;
    setBusy("approve");
    setActionError(null);
    setTickNote(null);
    try {
      await api.approveEpic(epicId, { digest });
      // Admit ready workstreams immediately so "ready" does not look stuck.
      try {
        const tick = await api.schedulerTick();
        await Promise.all([epic.reload(), timeline.reload(), workstreams.reload()]);
        const refreshed = await api.getWorkstreams(epicId);
        const rows = listField<Workstream>(refreshed.data, ["workstreams", "items"]).filter(
          (w) => !w.epicId || w.epicId === epicId,
        );
        setTickNote(
          formatSchedulerTickNote(tick.data, rows, { prefix: "Plan approved." }),
        );
      } catch (tickErr) {
        setTickNote(
          `Plan approved, but scheduler tick failed: ${
            tickErr instanceof Error ? tickErr.message : String(tickErr)
          }`,
        );
        await Promise.all([epic.reload(), timeline.reload(), workstreams.reload()]);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function runWsAction(
    action: "pause" | "resume" | "cancel" | "fixup",
    workstreamId: string,
  ) {
    setBusy(`${action}:${workstreamId}`);
    setActionError(null);
    try {
      if (action === "pause") await api.pauseWorkstream(workstreamId);
      else if (action === "resume") await withScopeWarning((choice) => api.resumeWorkstream(workstreamId, choice));
      else if (action === "fixup") await withScopeWarning((choice) => api.allowFixup(workstreamId, choice));
      else await api.cancelWorkstream(workstreamId, { reason: "cancelled from console" });
      await Promise.all([timeline.reload(), workstreams.reload(), needsYou.reload()]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="page">
      <p className="crumb">
        <Link to="/epics">Epics</Link>
        <span aria-hidden="true"> / </span>
        <span>Epic</span>
      </p>

      <DataState state={epic.state} onRetry={epic.reload}>
        {(data) => (
          <>
            <header className="page-head">
              <h1>{data.title}</h1>
              <p>
                <span className="status-text">{data.status}</span>
                {data.repo ? (
                  <>
                    {" · "}
                    <span className="mono">{data.repo}</span>
                  </>
                ) : null}
                {data.githubUrl || data.githubIssueUrl ? (
                  <>
                    {" · "}
                    <a
                      href={data.githubUrl || data.githubIssueUrl || "#"}
                      rel="noopener noreferrer"
                      target="_blank"
                    >
                      GitHub epic
                    </a>
                  </>
                ) : null}
              </p>
            </header>

            <EpicCompletion
              epic={data}
              onChanged={() => Promise.all([epic.reload(), timeline.reload(), workstreams.reload()])}
            />

            <MilestonePanel
              epicId={epicId}
              completed={completed}
              onChanged={() => void Promise.all([epic.reload(), timeline.reload(), workstreams.reload()])}
            />

            <section className="panel" aria-labelledby="plan-title">
              <div className="section-head row">
                <div>
                  <h2 id="plan-title">Plan digest</h2>
                  <p>Immutable digest of the normalized plan; approval is tied to this revision.</p>
                </div>
                <div className="hero-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={runPlan}
                    disabled={busy !== null || completed}
                  >
                    {busy === "plan" ? "Proposing…" : "Propose next milestone"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={runApprove}
                    disabled={busy !== null || completed || !plan?.digest}
                  >
                    {busy === "approve" ? "Approving…" : "Approve plan"}
                  </button>
                </div>
              </div>
              {actionError ? (
                <p className="form-error" role="alert">
                  {actionError}
                </p>
              ) : null}
              {plan ? (
                <dl className="kv">
                  <div>
                    <dt>Revision</dt>
                    <dd className="mono">{plan.revisionId || "—"}</dd>
                  </div>
                  <div>
                    <dt>Digest</dt>
                    <dd className="mono">{plan.digest || "—"}</dd>
                  </div>
                  <div>
                    <dt>Budget auth</dt>
                    <dd>
                      <MoneyCell micros={plan.budgetAuthorizationMicros} />
                    </dd>
                  </div>
                  <div>
                    <dt>Created</dt>
                    <dd>{formatWhen(plan.createdAt)}</dd>
                  </div>
                  {plan.summary ? (
                    <div className="span-2">
                      <dt>Summary</dt>
                      <dd className="kv-scroll">{plan.summary}</dd>
                    </div>
                  ) : null}
                </dl>
              ) : (
                <p className="muted">No plan revision yet.</p>
              )}
              {data.approvedDigest ? (
                <p className="muted">
                  Approved digest: <code className="mono">{data.approvedDigest}</code>
                </p>
              ) : null}
            </section>
          </>
        )}
      </DataState>

      <section className="panel" aria-labelledby="map-title">
        <div className="section-head row">
          <div>
            <h2 id="map-title">Execution map</h2>
            <p>Dependency order and live claim state. Click a node for its session: live while it runs, the last run otherwise.</p>
          </div>
          <div className="hero-actions">
            <Link className="btn btn-secondary" to="/runtime">
              Runtime board
            </Link>
            <a
              className="btn btn-secondary"
              href={
                activeExec?.session?.sessionRef
                  ? cezarRunUrl(activeExec.session.sessionRef)
                  : cezarCockpitUrl()
              }
              target="_blank"
              rel="noopener noreferrer"
              title="Cezar cockpit (SSH tunnel to VPS :4321). Live session UI when mode=cezar."
            >
              Cezar
            </a>
          </div>
        </div>
        {activeExec ? (
          <p className="tick-note" role="status">
            Now active: <span className="mono">{activeExec.key || activeExec.id}</span>
            {activeExec.checkpoint?.model
              ? ` · ${activeExec.checkpoint.model.split("/").pop()}`
              : ""}
            {activeExec.session?.agentId || activeExec.lease?.holder
              ? ` · ${activeExec.session?.agentId || activeExec.lease?.holder}`
              : ""}
            {activeExec.attempt?.state ? ` · attempt ${activeExec.attempt.state}` : ""}
          </p>
        ) : null}
        <WorkstreamDag workstreams={wsRows} dependencies={epicDeps} onSelect={setAttachWs} />
      </section>

      <AttachLightbox
        open={Boolean(attachWs)}
        onClose={() => setAttachWs(null)}
        launchId={attachLaunch?.id || null}
        kicker={[
          attachLaunch?.state === "claimed" ? "Live attach" : "Last session",
          attachWs?.key || attachWs?.id,
          (attachLaunch?.intent as { role?: string } | undefined)?.role,
        ]
          .filter(Boolean)
          .join(" · ")}
        title={
          attachModel.model
            ? attachModel.source === "intent"
              ? `${attachModel.model} · selected`
              : attachModel.model
            : "model unknown"
        }
        subtitle={[
          attachModel.source === "result" && attachModel.selected ? `selected ${attachModel.selected}` : null,
          attachLaunch?.claimedBy,
          attachLaunch?.state,
          attachWs?.title,
        ]
          .filter(Boolean)
          .join(" · ")}
      />

      <section className="panel" aria-labelledby="ws-title">
        <div className="section-head row">
          <div>
            <h2 id="ws-title">Workstreams</h2>
            <p>
              {autoOn
                ? `Control plane auto-ticks every ${Math.round((autoStatus?.intervalMs || 15000) / 1000)}s. Manual tick still available.`
                : "Auto-tick is off — ready streams need a manual tick (or plan approve) to launch."}{" "}
              Tick does nothing when nothing is <span className="mono">ready</span>.
            </p>
          </div>
          <div className="hero-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void runSchedulerTick()}
              disabled={busy !== null}
              title={
                posture.ready
                  ? `Admit ${posture.ready} ready workstream${posture.ready === 1 ? "" : "s"} now`
                  : "Force a tick now — explains posture if nothing is ready"
              }
            >
              {busy === "tick"
                ? "Ticking…"
                : posture.ready
                  ? `Tick now (${posture.ready} ready)`
                  : "Tick now"}
            </button>
          </div>
        </div>
        <p className="posture-line" aria-live="polite">
          <span className={autoOn ? "pill pill-teal tight" : "pill pill-amber tight"}>
            {autoOn ? "auto-tick on" : "auto-tick off"}
          </span>
          {autoStatus?.last?.at ? (
            <>
              <span aria-hidden="true">·</span>
              <span>
                last tick {formatWhen(autoStatus.last.at)}
                {autoStatus.last.launched
                  ? ` · launched ${autoStatus.last.launched}`
                  : ""}
              </span>
            </>
          ) : null}
          {wsRows.length ? (
            <>
              <span aria-hidden="true">·</span>
              <span>
                <strong>{posture.ready}</strong> ready
              </span>
              <span aria-hidden="true">·</span>
              <span>
                <strong>{posture.running}</strong> active
              </span>
              <span aria-hidden="true">·</span>
              <span>
                <strong>{posture.blocked}</strong> blocked
              </span>
            </>
          ) : null}
        </p>
        {tickNote ? (
          <p className="tick-note" role="status">
            {tickNote}
          </p>
        ) : null}
        <DataState
          state={workstreams.state}
          onRetry={workstreams.reload}
          empty={
            workstreams.state.status === "success" &&
            listField<Workstream>(workstreams.state.data, ["workstreams", "items"]).length === 0
          }
          emptyMessage="No workstreams for this epic."
        >
          {() => (
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Workstream</th>
                    <th scope="col">Status</th>
                    <th scope="col">Execution</th>
                    <th scope="col">Role</th>
                    <th scope="col">Branch / PR</th>
                    <th scope="col">Ops</th>
                  </tr>
                </thead>
                <tbody>
                  {wsRows.map((w) => {
                    const status = String(w.status || "").toLowerCase();
                    const canPause = [
                      "ready",
                      "queued",
                      "leased",
                      "running",
                      "validating",
                      "review",
                    ].includes(status);
                    // Parked by the repair limit after a rejected review: offer one more fixup.
                    const canFixup =
                      status === "waiting_human" && String(w.role || "").toLowerCase() === "implementer";
                    const canResume = status === "waiting_human";
                    const canCancel = ![
                      "merged",
                      "completed",
                      "cancelled",
                    ].includes(status);
                    const model = w.checkpoint?.model
                      ? w.checkpoint.model.split("/").pop()
                      : null;
                    const holder = w.lease?.holder || w.session?.agentId || w.agentId;
                    const humanGate =
                      status === "waiting_human" || status === "changes_requested";
                    const request = waiting.find((i) => i.workstreamId === w.id);
                    const scopeAsk = status === "waiting_human" ? request?.scope : undefined;
                    const canScope = canCancel && String(w.role || "").toLowerCase() !== "reviewer";
                    return (
                    <Fragment key={w.id}>
                    <tr className={humanGate ? "gate-human" : undefined}>
                      <td>
                        <span className="mono ws-key">{w.key || "—"}</span>
                        <span className="ws-title">{w.title || w.id}</span>
                        {w.blockedReason ? (
                          <span className="pill pill-danger tight" title={w.blockedReason}>
                            blocked
                          </span>
                        ) : null}
                        {scopeAsk ? <ScopeRequestNotes scope={scopeAsk} prRef={request?.prRef} /> : null}
                      </td>
                      <td>
                        <span className={workstreamStatePill(status)}>
                          {workstreamStateLabel(status)}
                        </span>
                      </td>
                      <td className="exec-cell">
                        {model || holder || w.attempt || w.session ? (
                          <>
                            {model ? (
                              <div>
                                <span className="muted">model </span>
                                <span className="mono">{model}</span>
                              </div>
                            ) : null}
                            {w.attempt?.state ? (
                              <div>
                                <span className="muted">attempt </span>
                                <span className="mono">{w.attempt.state}</span>
                              </div>
                            ) : null}
                            {holder ? (
                              <div>
                                <span className="muted">holder </span>
                                <span className="mono">{holder}</span>
                              </div>
                            ) : null}
                            {w.session?.sessionRef ? (
                              <div className="mono muted truncate" title={w.session.sessionRef}>
                                {w.session.sessionRef}
                              </div>
                            ) : null}
                          </>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td>{w.role || "—"}</td>
                      <td>
                        {w.branch ? <span className="mono">{w.branch}</span> : "—"}
                        {w.prUrl ? (
                          <>
                            {" · "}
                            <a href={w.prUrl} rel="noopener noreferrer" target="_blank">
                              PR
                            </a>
                          </>
                        ) : null}
                        {(w as { githubIssueUrl?: string }).githubIssueUrl ||
                        (w as { githubIssueRef?: string }).githubIssueRef ? (
                          <>
                            {" · "}
                            <a
                              href={
                                (w as { githubIssueUrl?: string }).githubIssueUrl ||
                                `https://github.com/${String(
                                  (w as { githubIssueRef?: string }).githubIssueRef,
                                ).replace("#", "/issues/")}`
                              }
                              rel="noopener noreferrer"
                              target="_blank"
                            >
                              issue
                            </a>
                          </>
                        ) : null}
                      </td>
                      <td>
                        <div className="hero-actions tight">
                          {canPause ? (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={busy !== null}
                              onClick={() => runWsAction("pause", w.id)}
                            >
                              Pause
                            </button>
                          ) : null}
                          {canFixup ? (
                            <button
                              type="button"
                              className="btn btn-primary"
                              disabled={busy !== null}
                              title="Re-run the implementer with the reviewer's findings, then review again"
                              onClick={() => {
                                if (window.confirm(`Allow one more automatic fixup for ${w.title || w.id}?`)) {
                                  void runWsAction("fixup", w.id);
                                }
                              }}
                            >
                              Allow another fixup
                            </button>
                          ) : null}
                          {canResume ? (
                            <button
                              type="button"
                              className="btn btn-primary"
                              disabled={busy !== null}
                              onClick={() => runWsAction("resume", w.id)}
                            >
                              Resume
                            </button>
                          ) : null}
                          {canScope ? (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              aria-expanded={scopeOpen === w.id}
                              aria-controls={`scope-${w.id}`}
                              onClick={() => setScopeOpen(scopeOpen === w.id ? null : w.id)}
                            >
                              Scope
                            </button>
                          ) : null}
                          {canCancel ? (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={busy !== null}
                              onClick={() => {
                                if (window.confirm(`Cancel workstream ${w.title || w.id}?`)) {
                                  void runWsAction("cancel", w.id);
                                }
                              }}
                            >
                              Cancel
                            </button>
                          ) : null}
                          {completed ? null : (
                            <RestoreButton
                              workstream={w}
                              onRestored={() => Promise.all([timeline.reload(), workstreams.reload()]).then(() => {})}
                            />
                          )}
                        </div>
                      </td>
                    </tr>
                    {scopeOpen === w.id ? (
                      <tr className="scope-row" id={`scope-${w.id}`}>
                        <td colSpan={6}>
                          <ScopeEditor
                            workstreamId={w.id}
                            current={w.scopeGlobs || []}
                            initial={scopeAsk?.asked}
                            locks={scopeLocks.state.status === "success" ? scopeLocks.state.data.locks : []}
                            mode={status === "waiting_human" ? "decision" : "widen"}
                            onDone={() =>
                              void Promise.all([
                                workstreams.reload(),
                                scopeLocks.reload(),
                                timeline.reload(),
                                needsYou.reload(),
                              ])
                            }
                          />
                        </td>
                      </tr>
                    ) : null}
                    </Fragment>
                    );
                  })}
                </tbody>
              </table>
          )}
        </DataState>
      </section>

      <section className="panel" aria-labelledby="tl-title">
        <div className="section-head">
          <h2 id="tl-title">Timeline</h2>
          <p>Durable chronological events — material decisions, not every heartbeat.</p>
        </div>
        <DataState
          state={timeline.state}
          onRetry={timeline.reload}
          empty={
            timeline.state.status === "success" &&
            listField<TimelineEvent>(timeline.state.data, ["events", "items"]).length === 0
          }
          emptyMessage="No timeline events yet."
        >
          {(data) => {
            const all = listField<TimelineEvent>(data, ["events", "items"]);
            // Long-running epics log thousands of events: show the newest by default.
            const events = showAllEvents ? all : all.slice(-TIMELINE_LIMIT);
            return (
              <>
              {all.length > TIMELINE_LIMIT ? (
                <p className="muted">
                  {showAllEvents ? `All ${all.length} events.` : `Latest ${TIMELINE_LIMIT} of ${all.length} events.`}{" "}
                  <button type="button" className="btn btn-secondary" onClick={() => setShowAllEvents((v) => !v)}>
                    {showAllEvents ? "Show latest only" : `Show all ${all.length}`}
                  </button>
                </p>
              ) : null}
              <ol className="timeline">
                {events.map((ev) => (
                  <li key={ev.id}>
                    <div className="tl-meta">
                      <time dateTime={ev.at}>{formatWhen(ev.at)}</time>
                      <span className="pill tight">{ev.type}</span>
                      {ev.publicationStatus && ev.publicationStatus !== "published" ? (
                        <span className="pill pill-amber tight">{ev.publicationStatus}</span>
                      ) : null}
                    </div>
                    <p>{ev.summary}</p>
                    <p className="muted">
                      {ev.agentId ? <span className="mono">{ev.agentId}</span> : null}
                      {ev.workstreamId ? (
                        <>
                          {ev.agentId ? " · " : null}
                          <span className="mono">{ev.workstreamId}</span>
                        </>
                      ) : null}
                      {ev.githubUrl ? (
                        <>
                          {" · "}
                          <a href={ev.githubUrl} rel="noopener noreferrer" target="_blank">
                            source
                          </a>
                        </>
                      ) : null}
                    </p>
                  </li>
                ))}
              </ol>
              </>
            );
          }}
        </DataState>
      </section>
    </div>
  );
}
