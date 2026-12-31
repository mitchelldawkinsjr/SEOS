import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { useResource } from "../hooks/useResource";
import {
  ago,
  attachedSummary,
  cloudSentence,
  cloudShort,
  stripTone,
  workerLabel,
  workerStatus,
  workerTone,
  workText,
} from "../lib/workerStrip";
import { ClaudeLoginActions } from "./ClaudeLoginActions";

/**
 * Worker health strip under the top bar: attached workers and cloud agents, what each is doing,
 * last seen, Claude login. One line at every screen size; it opens the list.
 */
export function WorkerStrip() {
  const { state, reload } = useResource(() => api.getWorkersV2(), []);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [open, setOpen] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const t = window.setInterval(() => {
      setNowMs(Date.now());
      void reload({ silent: true });
    }, 30_000);
    return () => window.clearInterval(t);
  }, [reload]);

  if (state.status !== "success") return null;
  const { cloud } = state.data;
  // Attached workers first, then cloud agents.
  const workers = [...(state.data.workers || [])].sort((a, b) => Number(Boolean(a.cloud)) - Number(Boolean(b.cloud)));
  if (!workers.length && !cloud?.last) return null;

  return (
    <div className={`worker-strip${expanded ? " is-open" : ""}`} role="region" aria-label="Worker health">
      <button
        type="button"
        className={`worker-summary worker-${stripTone(workers)}`}
        aria-expanded={expanded}
        aria-controls="worker-list"
        onClick={() => setExpanded(!expanded)}
      >
        <span className="worker-dot" aria-hidden="true" />
        <span className="worker-summary-text">{attachedSummary(workers)}</span>
        <span className="worker-summary-cloud">{cloudShort(cloud)}</span>
        <span className="material-symbols-outlined" aria-hidden="true">
          {expanded ? "expand_less" : "expand_more"}
        </span>
      </button>
      <div className="worker-strip-inner" id="worker-list">
        {workers.map((w) => {
          const login = w.claudeLogin?.needed;
          const work = workText(w);
          return (
            <div key={w.id} className={`worker-chip worker-${workerTone(w)}${w.cloud ? " worker-cloud" : ""}`}>
              <span className="worker-dot" aria-hidden="true" />
              <span className="mono worker-name" title={w.id}>
                {workerLabel(w)}
              </span>
              {w.cloud ? <span className="worker-tag">cloud</span> : null}
              <span className="muted">
                {workerStatus(w)} · {ago(w.lastSeenAt, nowMs)}
              </span>
              {work ? (
                <span className="worker-work" title={work}>
                  {w.work?.epicId ? <Link to={`/epics/${encodeURIComponent(w.work.epicId)}`}>{work}</Link> : work}
                </span>
              ) : null}
              {login ? (
                <button
                  type="button"
                  className="worker-login"
                  aria-expanded={open === w.id}
                  onClick={() => setOpen(open === w.id ? null : w.id)}
                >
                  Claude login needed
                </button>
              ) : null}
              {login && open === w.id ? (
                <div className="worker-pop">
                  <ClaudeLoginActions workerId={w.id} compact onDone={() => void reload({ silent: true })} />
                </div>
              ) : null}
            </div>
          );
        })}
        {workers.some((w) => w.cloud) ? null : <span className="muted worker-none">{cloudSentence(cloud, nowMs)}</span>}
      </div>
    </div>
  );
}
