import type { ReactNode } from "react";
import type { ResourceState } from "../hooks/useResource";
import { formatWhen } from "../lib/format";

interface Props<T> {
  state: ResourceState<T>;
  empty?: boolean;
  emptyMessage?: string;
  onRetry?: () => void;
  children: (data: T) => ReactNode;
}

export function DataState<T>({
  state,
  empty = false,
  emptyMessage = "Nothing here yet.",
  onRetry,
  children,
}: Props<T>) {
  const hasData =
    (state.status === "success" ||
      state.status === "error" ||
      state.status === "loading") &&
    state.data !== undefined;

  if (!hasData && (state.status === "idle" || state.status === "loading")) {
    return (
      <div className="state-block" role="status" aria-live="polite">
        <p className="state-title">Loading</p>
        <p className="state-copy">Fetching control-plane state…</p>
      </div>
    );
  }

  if (state.status === "error" && !state.data) {
    return (
      <div className="state-block state-error" role="alert">
        <p className="state-title">Unavailable</p>
        <p className="state-copy">{state.error.message}</p>
        {onRetry ? (
          <button type="button" className="btn btn-secondary" onClick={onRetry}>
            Retry
          </button>
        ) : null}
      </div>
    );
  }

  if (!hasData || state.data === undefined) {
    return (
      <div className="state-block" role="status">
        <p className="state-title">Loading</p>
      </div>
    );
  }

  const data = state.data;
  const stale =
    state.status === "error" ||
    (state.status === "success" && state.stale) ||
    (state.status === "loading" && Boolean(state.stale));
  const fetchedAt =
    state.status === "success" || state.status === "error" || state.status === "loading"
      ? state.fetchedAt
      : undefined;

  return (
    <div className={stale ? "stale-wrap" : undefined}>
      {stale ? (
        <p className="stale-banner" role="status">
          Showing stale data
          {fetchedAt ? ` from ${formatWhen(fetchedAt)}` : ""}.
          {state.status === "error" ? ` ${state.error.message}` : ""}
          {onRetry ? (
            <>
              {" "}
              <button type="button" className="linkish" onClick={onRetry}>
                Refresh
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      {empty ? (
        <div className="state-block" role="status">
          <p className="state-title">Empty</p>
          <p className="state-copy">{emptyMessage}</p>
        </div>
      ) : (
        children(data)
      )}
    </div>
  );
}
