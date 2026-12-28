import { useMemo, useState } from "react";
import { api, ApiError } from "../api/client";
import type { ScopeLock } from "../api/client";
import { withScopeWarning } from "../lib/scopeWarning";

interface Props {
  workstreamId: string;
  /** Paths the stream may already touch. */
  current: string[];
  /** Paths to start the box with (a scope request's asked paths). */
  initial?: string[];
  /** Locks other streams hold in this repo. Only exact matches on typed paths block. */
  locks?: ScopeLock[];
  /** "decision" answers a parked scope request (add + resume); "widen" only adds paths. */
  mode: "decision" | "widen";
  onDone?: () => void;
}

function parsePaths(text: string): string[] {
  return [...new Set(text.split(/[\n,]/).map((s) => s.trim()).filter(Boolean))];
}

function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    const code = err.body && typeof err.body === "object" ? (err.body as { code?: string }).code : undefined;
    return code ? `${err.message} (${code})` : err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Scope panel: current paths, add paths with the server's own checks, and when another
 * stream holds a path, offer to wait, depend on it, or move the path over.
 */
export function ScopeEditor({ workstreamId, current, initial = [], locks = [], mode, onDone }: Props) {
  const [text, setText] = useState(initial.join("\n"));
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const typed = useMemo(() => parsePaths(text), [text]);
  const blocking = useMemo(
    () => locks.filter((l) => l.workstreamId !== workstreamId && typed.includes(l.glob)),
    [locks, typed, workstreamId],
  );

  /** `fn` resolving to false means the owner went back to add files: nothing was sent. */
  async function run(label: string, fn: () => Promise<unknown>, okText: string) {
    setBusy(label);
    setMessage(null);
    try {
      if ((await fn()) === false) return;
      setMessage({ tone: "ok", text: okText });
      onDone?.();
    } catch (err) {
      setMessage({ tone: "error", text: errorText(err) });
    } finally {
      setBusy(null);
    }
  }

  const inputId = `scope-paths-${workstreamId}`;
  const addLabel = mode === "decision" ? "Add paths and resume" : "Add paths";

  return (
    <div className="scope-editor">
      <p className="scope-current">
        <span className="muted">Can change now: </span>
        {current.length ? (
          current.map((g) => (
            <code key={g} className="scope-path">
              {g}
            </code>
          ))
        ) : (
          <span className="muted">no paths yet</span>
        )}
      </p>

      <label htmlFor={inputId} className="scope-label">
        {mode === "decision" ? "Paths to add (edit before you add them)" : "Add paths, one per line"}
      </label>
      <textarea
        id={inputId}
        className="scope-input mono"
        rows={Math.min(6, Math.max(2, typed.length + 1))}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="src/lib/example.ts"
        spellCheck={false}
      />

      {blocking.length ? (
        <ul className="scope-locks" aria-label="Paths another stream holds">
          {blocking.map((lock) => (
            <li key={`${lock.glob}:${lock.workstreamId}`}>
              <p>
                <code className="scope-path">{lock.glob}</code> is held by{" "}
                <strong className="mono">{lock.key}</strong> ({lock.running ? "running" : lock.state}).
                You can wait for it to finish, make this stream depend on it
                {lock.running ? "" : ", or move the path here"}.
              </p>
              <div className="scope-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-inline"
                  disabled={busy !== null}
                  onClick={() =>
                    run(
                      `dep:${lock.workstreamId}`,
                      () => api.addDependency(workstreamId, lock.workstreamId),
                      `This stream now waits for ${lock.key}.`,
                    )
                  }
                >
                  {busy === `dep:${lock.workstreamId}` ? "Saving…" : `Depend on ${lock.key}`}
                </button>
                {lock.running ? null : (
                  <button
                    type="button"
                    className="btn btn-secondary btn-inline"
                    disabled={busy !== null}
                    onClick={() =>
                      run(
                        `move:${lock.glob}`,
                        () => api.transferScope(workstreamId, lock.glob),
                        `Moved ${lock.glob} from ${lock.key} to this stream.`,
                      )
                    }
                  >
                    {busy === `move:${lock.glob}` ? "Moving…" : "Move path here"}
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="scope-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy !== null || typed.length === 0 || blocking.length > 0}
          title={blocking.length ? "Another stream holds one of these paths" : undefined}
          onClick={() =>
            run(
              "add",
              () =>
                mode === "decision"
                  ? withScopeWarning((choice) => api.scopeDecision(workstreamId, typed, choice))
                  : api.widenScope(workstreamId, typed),
              mode === "decision" ? "Paths added and the stream is moving again." : "Paths added.",
            )
          }
        >
          {busy === "add" ? "Saving…" : addLabel}
        </button>
      </div>

      {message ? (
        <p className={message.tone === "error" ? "form-error" : "muted"} role={message.tone === "error" ? "alert" : "status"}>
          {message.text}
        </p>
      ) : null}
    </div>
  );
}
