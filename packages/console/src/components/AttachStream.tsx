import { memo, useEffect, useId, useRef, useState } from "react";
import { api } from "../api/client";
import { splitDiffs } from "../lib/attachDiff";
import { DiffFileBlock } from "./DiffView";
import { LaunchChanges } from "./LaunchChanges";

export type StreamEvent = { seq: number; at?: string; kind?: string; text: string };

const isFullKind = (kind?: string) => String(kind || "").endsWith(".full");

/** Summary view hides `.full` twins; full view shows them plus lines that have no twin (status, diff). */
function inView(e: StreamEvent, full: boolean): boolean {
  if (isFullKind(e.kind)) return full;
  return !full || e.kind === "status" || e.kind === "diff";
}

function attachBody(e: StreamEvent): string | null {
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
  return text;
}

/** One line of the transcript: clock, text, and any diff in it as GitHub-style blocks. */
export const AttachEvent = memo(function AttachEvent({ event: e }: { event: StreamEvent }) {
  const text = attachBody(e);
  if (!text) return null;
  const clock = e.at ? String(e.at).slice(11, 19) : "";
  const bang = e.kind === "err" || e.kind === "err.full" ? "! " : "";
  const prefix = `${clock ? `${clock}  ` : ""}${bang}`;
  const pad = " ".repeat(prefix.length);
  const parts = splitDiffs(text);
  return (
    <div className="attach-event">
      {parts.map((part, i) => {
        const lead = i === 0 ? prefix : pad;
        if (part.type === "text") return <div key={i}>{lead + part.text.split("\n").join(`\n${pad}`)}</div>;
        const count = part.files.length;
        return (
          <div key={i}>
            {i === 0 ? <div className="muted">{`${lead}${count} ${count === 1 ? "file" : "files"} changed`}</div> : null}
            {part.files.map((file, n) => (
              <DiffFileBlock key={n} file={file} />
            ))}
            {part.note ? <div className="muted">{pad + part.note}</div> : null}
          </div>
        );
      })}
    </div>
  );
});

type ChangesSummary = { rev: number; files: number };

type Props = {
  launchId: string | null;
  /** Extra class on the scrollable pane (e.g. lightbox taller pane). */
  className?: string;
  emptyHint?: string;
  defaultFullView?: boolean;
  showToolbar?: boolean;
};

/** Live tee poller + rendered transcript (same view as Runtime Attach). */
export function AttachStream({
  launchId,
  className,
  emptyHint,
  defaultFullView = false,
  showToolbar = true,
}: Props) {
  const [streamLines, setStreamLines] = useState<StreamEvent[]>([]);
  const [fullView, setFullView] = useState(defaultFullView);
  const [tab, setTab] = useState<"output" | "changes">("output");
  const [changes, setChanges] = useState<ChangesSummary | null>(null);
  const streamSeq = useRef(0);
  const streamBox = useRef<HTMLDivElement | null>(null);
  // Follow new lines only while the reader is at the end, so a diff they scrolled up to stays put.
  const atEnd = useRef(true);
  const paneId = useId();

  useEffect(() => {
    setTab("output");
    setChanges(null);
    atEnd.current = true;
    if (!launchId) {
      setStreamLines([]);
      streamSeq.current = 0;
      return;
    }
    let cancelled = false;
    streamSeq.current = 0;
    setStreamLines([]);
    const pull = async () => {
      try {
        const res = await api.getRemoteLaunchEvents(launchId, {
          after: streamSeq.current,
          limit: 200,
        });
        if (cancelled) return;
        const payload = res.data;
        const next = payload.changes || null;
        setChanges((prev) => (prev?.rev === next?.rev ? prev : next));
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
  }, [launchId]);

  const hasFull = streamLines.some((e) => isFullKind(e.kind));
  const visibleLines = hasFull ? streamLines.filter((e) => inView(e, fullView)) : streamLines;

  useEffect(() => {
    const el = streamBox.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [streamLines, fullView, tab]);

  const hasText = visibleLines.some((e) => attachBody(e));

  const waiting = launchId
    ? emptyHint || "Waiting for the session to speak or call a tool…"
    : "No launch to attach.";

  const paneClass = ["attach-stream", className].filter(Boolean).join(" ");
  const showChanges = tab === "changes" && Boolean(launchId);
  const tabButton = (name: "output" | "changes", label: string) => (
    <button
      type="button"
      role="tab"
      className="attach-tab"
      aria-selected={showChanges === (name === "changes")}
      aria-controls={paneId}
      onClick={() => setTab(name)}
    >
      {label}
    </button>
  );

  return (
    <div className="attach-stream-wrap">
      {showToolbar ? (
        <div className="attach-toolbar">
          {launchId ? (
            <div className="attach-tabs" role="tablist" aria-label="Session view">
              {tabButton("output", "Output")}
              {tabButton("changes", changes?.files ? `Changes (${changes.files})` : "Changes")}
            </div>
          ) : null}
          {showChanges ? null : (
            <>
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
            </>
          )}
        </div>
      ) : null}
      {showChanges && launchId ? (
        <div className={`${paneClass} attach-changes`} id={paneId} role="tabpanel" aria-label="Changes" tabIndex={0}>
          <LaunchChanges key={launchId} launchId={launchId} rev={changes?.rev ?? 0} />
        </div>
      ) : (
        <div
          className={paneClass}
          id={paneId}
          ref={streamBox}
          role="log"
          aria-label="Session output"
          tabIndex={0}
          onScroll={(e) => {
            const el = e.currentTarget;
            atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }}
        >
          {!visibleLines.length
            ? waiting
            : hasText
              ? visibleLines.map((e, i) => <AttachEvent key={e.seq ?? i} event={e} />)
              : "No session text yet — waiting for the model to speak or call a tool."}
        </div>
      )}
    </div>
  );
}
