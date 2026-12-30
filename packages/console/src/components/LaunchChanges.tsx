import { useEffect, useMemo, useState } from "react";
import { api, type LaunchChanges as Changes } from "../api/client";
import { splitDiffs, type DiffFile } from "../lib/attachDiff";
import { DiffCounts, DiffFileBlock } from "./DiffView";

/** Why there is no diff to show, in words; null when there is one. */
export function noChangesText(view: Changes): string | null {
  if (view.changes?.files.length) return null;
  const live = view.state === "claimed";
  if (view.source === "cloud") {
    return "A cloud agent runs this session, so SEOS can't read its files while it works. They show on GitHub once the agent pushes its branch.";
  }
  if (view.source === "reviewer") return "A reviewer reads the pull request and changes no files.";
  if (view.changes) return live ? "No files changed yet." : "This session changed no files.";
  return live
    ? "No update from the worker yet. A Mac worker from before this view never sends one: update it to see changes here."
    : "This session was recorded before workers sent their changes, so there is no diff to show.";
}

type Props = { launchId: string; /** Moves when the worker has sent a newer diff. */ rev: number };

/** Everything the launch has changed so far, as one unified diff against its base branch. */
export function LaunchChanges({ launchId, rev }: Props) {
  const [view, setView] = useState<Changes | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.getRemoteLaunchChanges(launchId).then(
      (res) => {
        if (cancelled) return;
        setView(res.data);
        setFailed(false);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [launchId, rev]);

  const files = useMemo(
    () =>
      (view?.changes?.files || []).map((f) => {
        const part = splitDiffs(f.patch).find((p) => p.type === "diff");
        const parsed = part?.type === "diff" ? part.files[0] : null;
        const file: DiffFile = { rows: [], ...parsed, path: f.path, oldPath: f.oldPath, status: f.status, added: f.added, removed: f.removed };
        return file;
      }),
    [view],
  );

  if (!view) {
    return <p className="changes-empty">{failed ? "The control plane didn't answer with this session's changes." : "Loading changes…"}</p>;
  }
  const none = noChangesText(view);
  if (none) {
    return (
      <p className="changes-empty">
        {none}
        {view.link ? (
          <>
            {" "}
            <a href={view.link.url} target="_blank" rel="noopener noreferrer">
              {view.link.kind === "pull_request" ? "Open the pull request's diff" : "Compare the branch on GitHub"}
            </a>
          </>
        ) : null}
      </p>
    );
  }
  const { totals, base, moreFiles } = view.changes!;
  return (
    <>
      <p className="changes-summary">
        {totals.files} {totals.files === 1 ? "file" : "files"} changed compared with <span className="mono">{base}</span>{" "}
        <DiffCounts added={totals.added} removed={totals.removed} />
        {view.at ? <span className="muted"> · updated {view.at.slice(11, 19)} UTC</span> : null}
        {failed ? <span className="muted"> · the last refresh failed</span> : null}
      </p>
      {files.map((f) => (
        <DiffFileBlock key={f.path} file={f} fold />
      ))}
      {moreFiles > 0 ? (
        <p className="changes-empty">
          {moreFiles} more {moreFiles === 1 ? "file is" : "files are"} not shown, because this diff is too large.
        </p>
      ) : null}
    </>
  );
}
