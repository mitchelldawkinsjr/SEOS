import { useState } from "react";
import { api } from "../api/client";

/**
 * Fix a worker's lapsed Claude login: open the login in Terminal on that Mac (the owner finishes
 * the sign-in there; no credential passes through the Command Center), then mark it fixed.
 */
export function ClaudeLoginActions({
  workerId,
  compact = false,
  onDone,
}: {
  workerId: string;
  compact?: boolean;
  onDone?: () => void;
}) {
  const [busy, setBusy] = useState<"open" | "done" | null>(null);
  const [note, setNote] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  async function run(kind: "open" | "done") {
    setBusy(kind);
    setNote(null);
    try {
      if (kind === "open") {
        await api.openClaudeLogin(workerId);
        setNote({
          tone: "ok",
          text: "Terminal opens on that Mac within about 30 seconds. Finish the sign-in there, then tap I've logged in.",
        });
      } else {
        await api.claudeLoginDone(workerId);
        setNote({ tone: "ok", text: "Claude launches can use this worker again." });
        onDone?.();
      }
    } catch (err) {
      setNote({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  }

  const cls = compact ? "btn btn-secondary btn-inline" : "btn btn-secondary";
  return (
    <div className="scope-actions">
      <button type="button" className={compact ? "btn btn-primary btn-inline" : "btn btn-primary"} disabled={busy !== null} onClick={() => run("open")}>
        {busy === "open" ? "Asking…" : "Log in on Mac"}
      </button>
      <button type="button" className={cls} disabled={busy !== null} onClick={() => run("done")}>
        {busy === "done" ? "Saving…" : "I've logged in"}
      </button>
      {note ? (
        <p className={note.tone === "error" ? "form-error" : "muted"} role={note.tone === "error" ? "alert" : "status"}>
          {note.text}
        </p>
      ) : null}
    </div>
  );
}
