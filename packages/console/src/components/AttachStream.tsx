import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api/client";
import { diffLineKind, looksLikeDiff } from "../lib/attachDiff";

export type StreamEvent = { seq: number; at?: string; kind?: string; text: string };

const isFullKind = (kind?: string) => String(kind || "").endsWith(".full");

/** Summary view hides `.full` twins; full view shows them plus lines that have no twin (status). */
function inView(e: StreamEvent, full: boolean): boolean {
  if (isFullKind(e.kind)) return full;
  return !full || e.kind === "status";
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

/** Clock prefix + optional unified-diff coloring (add/del/hunk like `git diff --color`). */
export function renderAttachEvent(e: StreamEvent, key: string | number): ReactNode {
  const text = attachBody(e);
  if (!text) return null;
  const clock = e.at ? String(e.at).slice(11, 19) : "";
  const bang = e.kind === "err" || e.kind === "err.full" ? "! " : "";
  const prefix = `${clock ? `${clock}  ` : ""}${bang}`;
  const pad = " ".repeat(prefix.length);
  const lines = text.split("\n");
  const asDiff = looksLikeDiff(text);

  return (
    <Fragment key={key}>
      {lines.map((line, i) => {
        const lead = i === 0 ? prefix : pad;
        const kind = asDiff ? diffLineKind(line) : null;
        const cls =
          kind && kind !== "ctx"
            ? `diff-line diff-${kind}`
            : asDiff
              ? "diff-line"
              : undefined;
        return (
          <span key={i} className={cls}>
            {lead}
            {line}
            {asDiff ? null : "\n"}
          </span>
        );
      })}
      {asDiff ? "\n" : null}
    </Fragment>
  );
}

type Props = {
  launchId: string | null;
  /** Extra class on the scrollable pre (e.g. lightbox taller pane). */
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
  const streamSeq = useRef(0);
  const streamBox = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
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
    if (el) el.scrollTop = el.scrollHeight;
  }, [streamLines, fullView]);

  const attachNodes = visibleLines
    .map((e, i) => renderAttachEvent(e, e.seq ?? i))
    .filter(Boolean);

  const waiting = launchId
    ? emptyHint || "Waiting for the session to speak or call a tool…"
    : "No launch to attach.";

  return (
    <div className="attach-stream-wrap">
      {showToolbar ? (
        <div className="attach-toolbar">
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
      ) : null}
      <pre
        className={["attach-stream", className].filter(Boolean).join(" ")}
        ref={streamBox}
        aria-live="polite"
      >
        {visibleLines.length
          ? attachNodes.length
            ? attachNodes
            : "No session text yet — waiting for the model to speak or call a tool."
          : waiting}
      </pre>
    </div>
  );
}
