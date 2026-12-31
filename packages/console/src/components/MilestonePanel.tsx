import { useEffect, useState } from "react";
import { api, type Milestone, type MilestonesResponse, type PlanStream } from "../api/client";
import { DataState } from "./DataState";
import { MilestoneEditor } from "./MilestoneEditor";
import { useResource } from "../hooks/useResource";

const STATUS_LABEL: Record<Milestone["status"], string> = {
  done: "Done",
  running: "Running",
  merged_unaccepted: "Merged, not accepted",
  draft: "Plan drafted",
  not_started: "Not started",
};
const STATUS_PILL: Record<Milestone["status"], string> = {
  done: "pill tight",
  running: "pill pill-teal tight",
  merged_unaccepted: "pill pill-amber tight",
  draft: "pill pill-amber tight",
  not_started: "pill tight",
};

const initialDeps = (draft: NonNullable<MilestonesResponse["draft"]>) =>
  (draft.plan.dependencies || []).map((d) => `${d.from} > ${d.to}`).join("\n");

const splitGlobs = (v: string) =>
  v.split(/[\s,]+/).map((g) => g.trim()).filter(Boolean);

/**
 * Milestone → plan → run. Lists the epic's Mn sections with live status, drafts a
 * plan for one, lets the owner narrow scopes / order before approving, then runs it.
 */
export function MilestonePanel({
  epicId,
  completed = false,
  onChanged,
}: {
  epicId: string;
  /** A completed epic shows its milestones but plans and approves nothing. */
  completed?: boolean;
  onChanged: () => void;
}) {
  const ms = useResource(() => api.getMilestones(epicId), [epicId]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [scopes, setScopes] = useState<Record<string, string>>({});
  const [deps, setDeps] = useState("");
  const [editing, setEditing] = useState(false);

  const data: MilestonesResponse | undefined =
    ms.state.status === "success" ? ms.state.data : undefined;
  const draft = data?.draft || null;

  // Load the draft into the editor whenever a new revision arrives.
  useEffect(() => {
    if (!draft) return;
    setScopes(
      Object.fromEntries(draft.plan.workstreams.map((w) => [w.key, w.scopeGlobs.join(", ")])),
    );
    setDeps(initialDeps(draft));
  }, [draft?.digest]);

  async function act(label: string, fn: () => Promise<string | void>) {
    setBusy(label);
    setError(null);
    setNote(null);
    try {
      const msg = await fn();
      if (msg) setNote(msg);
      await ms.reload();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  const refresh = () =>
    act("refresh", async () => {
      const r = await api.refreshEpic(epicId);
      return r.data.changed ? "Updated from the GitHub issue." : "Already up to date with the GitHub issue.";
    });

  const planMilestone = (id: string) =>
    act(`plan:${id}`, async () => {
      await api.planEpic(epicId, { milestone: id });
      return `${id} plan drafted. Review scopes and order below, then approve.`;
    });

  function editedPlan() {
    if (!draft) throw new Error("No draft plan");
    const keys = new Set(draft.plan.workstreams.map((w) => w.key));
    const dependencies = deps
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [from, to] = l.split(/\s*>\s*/);
        if (!keys.has(from) || !keys.has(to)) throw new Error(`Unknown key in dependency "${l}"`);
        return { from, to, condition: "merged" };
      });
    const workstreams: PlanStream[] = draft.plan.workstreams.map((w) => {
      const globs = splitGlobs(scopes[w.key] ?? w.scopeGlobs.join(","));
      if (!globs.length) throw new Error(`${w.key} needs at least one scope glob`);
      return { ...w, scopeGlobs: globs };
    });
    // A reviewer always waits for the stream it reviews.
    for (const w of workstreams) {
      if (w.reviewsKey && !dependencies.some((d) => d.from === w.reviewsKey && d.to === w.key)) {
        dependencies.push({ from: w.reviewsKey, to: w.key, condition: "merged" });
      }
    }
    return { ...draft.plan, workstreams, dependencies };
  }

  const saveDraft = () =>
    act("save", async () => {
      await api.planEpic(epicId, { plan: editedPlan() });
      return "Draft updated (new digest).";
    });

  const approveAndRun = () =>
    act("approve", async () => {
      if (!draft) throw new Error("No draft plan");
      const dirty =
        deps !== initialDeps(draft) ||
        draft.plan.workstreams.some((w) => splitGlobs(scopes[w.key] ?? "").join(",") !== w.scopeGlobs.join(","));
      if (dirty) throw new Error("You have unsaved edits. Save the draft first, then approve.");
      if (!window.confirm(`Approve ${draft.milestone} plan ${draft.digest.slice(0, 12)}… and start workers?`)) return;
      await api.approveEpic(epicId, { digest: draft.digest });
      await api.schedulerTick().catch(() => null);
      return `${draft.milestone} approved. Work threads created; workers pick up unblocked streams.`;
    });

  return (
    <section className="panel" aria-labelledby="ms-title">
      <div className="section-head row">
        <div>
          <h2 id="ms-title">Milestones</h2>
          <p>
            Read from the epic's GitHub issue (updates when the issue is edited). Plan a milestone, adjust its streams, approve to run.
            {data ? (data.autoApprove ? " Next milestone auto-runs when one finishes." : " A finished milestone drafts the next plan for your review.") : null}
          </p>
        </div>
        <div className="hero-actions">
          <button type="button" className="btn btn-secondary" onClick={refresh} disabled={busy !== null || editing}>
            {busy === "refresh" ? "Refreshing…" : "Refresh from issue"}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            aria-expanded={editing}
            onClick={() => setEditing(!editing)}
            disabled={busy !== null || !data}
          >
            {editing ? "Close editor" : "Change milestones"}
          </button>
        </div>
      </div>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {note ? <p className="tick-note" role="status">{note}</p> : null}
      <DataState state={ms.state} onRetry={ms.reload}>
        {(d) => (
          <>
            {editing ? (
              <MilestoneEditor
                key={d.digest || "ms"}
                epicId={epicId}
                milestones={d.milestones}
                digest={d.digest}
                nextPicked={d.nextPicked}
                onCancel={() => setEditing(false)}
                onSaved={(msg) => {
                  setEditing(false);
                  setNote(msg);
                  void ms.reload();
                  onChanged();
                }}
              />
            ) : null}
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Milestone</th>
                  <th scope="col">Status</th>
                  <th scope="col">Progress</th>
                  <th scope="col"><span className="visually-hidden">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {d.milestones.map((m) => (
                  <MilestoneRow
                    key={m.id}
                    m={m}
                    picked={d.nextPicked === m.id}
                    open={open === m.id}
                    onToggle={() => setOpen(open === m.id ? null : m.id)}
                    canPlan={!completed && !d.draft && (m.status === "not_started")}
                    busy={busy}
                    onPlan={() => planMilestone(m.id)}
                  />
                ))}
              </tbody>
            </table>

            {d.draft && !completed ? (
              <div className="surface-panel" aria-labelledby="draft-title">
                <h3 id="draft-title">
                  Draft plan: {d.draft.milestone || "plan"}{" "}
                  <span className="mono muted">rev {d.draft.revision} · {d.draft.digest.slice(0, 12)}</span>
                </h3>
                <p className="muted">
                  Give each implementer its own folders so streams run in parallel; overlapping scopes run one at a time.
                </p>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">Key</th>
                      <th scope="col">Stream</th>
                      <th scope="col">Scope globs</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.draft.plan.workstreams.map((w) => (
                      <tr key={w.key}>
                        <td className="mono">{w.key}</td>
                        <td>
                          <span className="ws-title">{w.title || w.key}</span>
                          <br />
                          <span className="muted">
                            {w.role}
                            {w.reviewsKey ? ` of ${w.reviewsKey}` : ""}
                          </span>
                        </td>
                        <td>
                          <label className="visually-hidden" htmlFor={`scope-${w.key}`}>
                            Scope globs for {w.key}
                          </label>
                          <input
                            id={`scope-${w.key}`}
                            className="mono"
                            style={{ width: "100%" }}
                            value={scopes[w.key] ?? ""}
                            onChange={(e) => setScopes({ ...scopes, [w.key]: e.target.value })}
                            disabled={busy !== null}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <label htmlFor="draft-deps">
                  <strong>Order</strong>{" "}
                  <span className="muted">one per line, <code>A &gt; B</code> means B waits for A to merge. Reviewer edges are added automatically.</span>
                </label>
                <textarea
                  id="draft-deps"
                  className="mono"
                  rows={Math.max(3, deps.split("\n").length + 1)}
                  style={{ width: "100%" }}
                  value={deps}
                  onChange={(e) => setDeps(e.target.value)}
                  disabled={busy !== null}
                />
                <div className="hero-actions">
                  <button type="button" className="btn btn-secondary" onClick={saveDraft} disabled={busy !== null}>
                    {busy === "save" ? "Saving…" : "Save draft"}
                  </button>
                  <button type="button" className="btn btn-primary" onClick={approveAndRun} disabled={busy !== null}>
                    {busy === "approve" ? "Approving…" : "Approve & run"}
                  </button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </DataState>
    </section>
  );
}

function MilestoneRow({
  m,
  picked,
  open,
  onToggle,
  canPlan,
  busy,
  onPlan,
}: {
  m: Milestone;
  picked: boolean;
  open: boolean;
  onToggle: () => void;
  canPlan: boolean;
  busy: string | null;
  onPlan: () => void;
}) {
  return (
    <>
      <tr>
        <td>
          <button type="button" className="linkish" aria-expanded={open} onClick={onToggle}>
            <span className="mono">{m.id}</span> {m.title}
          </button>
          {picked ? (
            <span className="pill pill-amber tight"> picked next</span>
          ) : m.next ? (
            <span className="pill pill-amber tight"> next</span>
          ) : null}
        </td>
        <td>
          <span className={STATUS_PILL[m.status]}>{STATUS_LABEL[m.status]}</span>
        </td>
        <td>
          {m.progress
            ? `${m.progress.merged}/${m.progress.total} merged${m.progress.unaccepted?.length ? ` · ${m.progress.unaccepted.length} acceptance open` : ""}`
            : `${m.bullets.filter((b) => b.checked).length}/${m.bullets.length} checked`}
        </td>
        <td>
          {canPlan ? (
            <button type="button" className="btn btn-secondary" onClick={onPlan} disabled={busy !== null}>
              {busy === `plan:${m.id}` ? "Planning…" : `Plan ${m.id}`}
            </button>
          ) : null}
        </td>
      </tr>
      {open ? (
        <tr>
          <td colSpan={4}>
            <ul className="plain-list">
              {m.bullets.map((b, i) => (
                <li key={i}>
                  <span aria-hidden="true">{b.checked ? "☑" : "☐"}</span>{" "}
                  <span className="visually-hidden">{b.checked ? "Done: " : "Open: "}</span>
                  {b.text}
                </li>
              ))}
            </ul>
          </td>
        </tr>
      ) : null}
    </>
  );
}
