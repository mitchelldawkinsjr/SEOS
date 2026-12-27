import { useState } from "react";
import { getApiConfig } from "../api/client";
import {
  canRestoreWorkstream,
  promptAndRestoreWorkstream,
} from "./restore-controller.js";
import type { RestoreWorkstreamLike } from "./restore-controller.js";

export type RestoreButtonProps = {
  workstream: RestoreWorkstreamLike;
  onRestored?: () => void | Promise<void>;
};

export function RestoreButton({ workstream, onRestored }: RestoreButtonProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!canRestoreWorkstream(workstream)) return null;

  async function restore() {
    setBusy(true);
    setError(null);
    try {
      const result = await promptAndRestoreWorkstream({
        workstream,
        promptImpl: (message, defaultValue) => window.prompt(message, defaultValue),
        config: getApiConfig(),
        onRestored,
      });
      if (result.status === "missing-reason") {
        setError("A reason is required to restore a cancelled stream.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="btn btn-secondary"
        disabled={busy}
        onClick={() => void restore()}
      >
        {busy ? "Restoring…" : "Restore"}
      </button>
      {error ? (
        <span className="form-error" role="alert">
          {error}
        </span>
      ) : null}
    </>
  );
}
