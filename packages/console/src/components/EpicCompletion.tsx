import { useState } from "react";
import { api, ApiError, type EpicCompletionPreview } from "../api/client";
import type { EpicDetail } from "../api/types";
import { formatWhen } from "../lib/format";
import { workstreamStateLabel } from "../lib/schedulerTick";

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/**
 * Mark an epic completed, or close one whose plan was never approved, or undo either. It first shows the streams it would cancel and
 * the milestones that aren't done; the server refuses if a stream opened since they were shown.
 */
export function EpicCompletion({ epic, onChanged }: { epic: EpicDetail; onChanged: () => Promise<unknown> }) {
  const [preview, setPreview] = useState<EpicCompletionPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const show = () => act(async () => setPreview((await api.previewEpicCompletion(epic.id)).data));

  const complete = (shown: EpicCompletionPreview) =>
    act(async () => {
      try {
        await api.completeEpic(epic.id, shown.open.map((w) => w.id));
      } catch (err) {
        // A stream opened since the list was shown: show the new list with the refusal.
        if (err instanceof ApiError && err.status === 409) {
          setPreview((await api.previewEpicCompletion(epic.id)).data);
        }
        throw err;
      }
      await onChanged();
      setPreview(null);
    });

  const reopen = () =>
    act(async () => {
      await api.reopenEpic(epic.id);
      await onChanged();
    });

  const errorLine = error ? (
    <p className="form-error" role="alert">
      {error}
    </p>
  ) : null;

  if (epic.status === "completed" || epic.status === "cancelled") {
    const closed = epic.status === "cancelled";
    const done = epic.completion;
    const cancelled = done?.cancelled || [];
    return (
      <section className="surface-panel" aria-label={closed ? "Epic closed" : "Epic completed"}>
        <p>
          {closed ? "Closed before it started" : "Marked completed"}
          {done?.at ? ` ${formatWhen(done.at)}` : ""}.
          {cancelled.length
            ? ` ${count(cancelled.length, "stream")} cancelled with it: ${cancelled.map((w) => w.key).join(", ")}.`
            : ""}
        </p>
        <p className="muted">
          Nothing starts in a {closed ? "closed" : "completed"} epic.
          {cancelled.length ? " Reopening brings those streams back; none runs until you resume it." : ""}
        </p>
        {errorLine}
        <div className="hero-actions">
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void reopen()}>
            {busy ? "Reopening…" : "Reopen epic"}
          </button>
        </div>
      </section>
    );
  }

  // Without an approved plan nothing was built, so the epic is closed rather than completed.
  const closing = preview ? preview.outcome === "cancelled" : !epic.approvedDigest;
  const verb = closing ? (epic.status === "draft" ? "Close draft" : "Close epic") : "Mark completed";

  if (!preview) {
    return (
      <>
        {errorLine}
        <div className="hero-actions">
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void show()}>
            {verb}
          </button>
        </div>
      </>
    );
  }

  const { open, unfinishedMilestones: milestones } = preview;
  return (
    <section className="surface-panel" aria-labelledby="complete-title">
      <h2 id="complete-title">{closing ? "Close this epic without building it?" : "Mark this epic completed?"}</h2>
      {open.length ? (
        <>
          <p>
            {count(open.length, "stream")} still open. {closing ? "Closing" : "Completing"} the epic cancels {open.length === 1 ? "it" : "them"};
            pull requests on GitHub stay as they are.
          </p>
          <ul className="plain-list">
            {open.map((w) => (
              <li key={w.id}>
                <span className="mono">{w.key}</span> {w.title}{" "}
                <span className="muted">
                  {w.state === "completed" ? "finished, PR not merged" : workstreamStateLabel(w.state)}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>{closing ? "It has no work streams." : `No open streams. ${count(preview.merged, "stream")} merged.`}</p>
      )}
      {milestones.length ? (
        <p>
          Not done: {milestones.map((m) => m.id).join(", ")}. {milestones.length === 1 ? "It stays" : "They stay"} on the
          epic as {milestones.length === 1 ? "it is" : "they are"}.
        </p>
      ) : null}
      <p className="muted">You can reopen the epic later.</p>
      {errorLine}
      <div className="hero-actions">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void complete(preview)}>
          {busy
            ? closing
              ? "Closing…"
              : "Completing…"
            : open.length
              ? `${closing ? "Close" : "Complete"} and cancel ${count(open.length, "stream")}`
              : verb}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          onClick={() => {
            setPreview(null);
            setError(null);
          }}
        >
          Keep it open
        </button>
      </div>
    </section>
  );
}
