import { useEffect, useState } from "react";
import { api } from "../api/client";
import { useResource } from "../hooks/useResource";
import { ClaudeLoginActions } from "./ClaudeLoginActions";

function ago(iso: string | undefined, nowMs: number): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

/** Worker health strip under the top bar: each worker, busy or idle, last seen, Claude login. */
export function WorkerStrip() {
  const { state, reload } = useResource(() => api.getWorkersV2(), []);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    const t = window.setInterval(() => {
      setNowMs(Date.now());
      void reload({ silent: true });
    }, 30_000);
    return () => window.clearInterval(t);
  }, [reload]);

  if (state.status !== "success") return null;
  const workers = state.data.workers || [];
  if (!workers.length) return null;

  return (
    <div className="worker-strip" role="region" aria-label="Worker health">
      <div className="worker-strip-inner">
        {workers.map((w) => {
          const name = String(w.meta?.hostname || w.id);
          const login = w.claudeLogin?.needed;
          const tone = login ? "danger" : w.healthy === false ? "warn" : "ok";
          return (
            <div key={w.id} className={`worker-chip worker-${tone}`}>
              <span className="worker-dot" aria-hidden="true" />
              <span className="mono worker-name" title={w.id}>
                {name}
              </span>
              <span className="muted">
                {w.healthy === false ? "offline" : w.busy ? "busy" : "idle"} · {ago(w.lastSeenAt, nowMs)}
              </span>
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
      </div>
    </div>
  );
}
