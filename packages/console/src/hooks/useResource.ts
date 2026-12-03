import { useCallback, useEffect, useRef, useState } from "react";

export type ResourceState<T> =
  | { status: "idle" }
  | { status: "loading"; data?: T; fetchedAt?: string; stale?: boolean }
  | { status: "success"; data: T; fetchedAt: string; stale: boolean }
  | {
      status: "error";
      error: Error;
      data?: T;
      fetchedAt?: string;
      stale: boolean;
    };

type Loader<T> = () => Promise<{ data: T; fetchedAt: string }>;

function isStalePayload(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  return (data as { stale?: boolean }).stale === true;
}

function stableEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function useResource<T>(loader: Loader<T>, deps: unknown[] = []) {
  const [state, setState] = useState<ResourceState<T>>({ status: "idle" });
  const cacheRef = useRef<{ data: T; fetchedAt: string } | null>(null);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const reload = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = Boolean(opts?.silent);
    // Silent polls keep status=success so UIs (Runtime board) do not flash Loading.
    if (!silent) {
      setState((prev) => {
        if (prev.status === "success") {
          return {
            status: "loading",
            data: prev.data,
            fetchedAt: prev.fetchedAt,
            stale: prev.stale,
          };
        }
        if (prev.status === "error" && prev.data) {
          return {
            status: "loading",
            data: prev.data,
            fetchedAt: prev.fetchedAt,
            stale: true,
          };
        }
        return { status: "loading" };
      });
    }

    try {
      const result = await loaderRef.current();
      cacheRef.current = result;
      const nextStale = isStalePayload(result.data);
      setState((prev) => {
        if (
          silent &&
          prev.status === "success" &&
          stableEqual(prev.data, result.data) &&
          prev.stale === nextStale
        ) {
          // Same payload — only bump freshness clock, skip a full re-render cascade.
          if (prev.fetchedAt === result.fetchedAt) return prev;
          return { ...prev, fetchedAt: result.fetchedAt };
        }
        return {
          status: "success",
          data: result.data,
          fetchedAt: result.fetchedAt,
          stale: nextStale,
        };
      });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      const cached = cacheRef.current;
      setState((prev) => {
        if (silent && prev.status === "success" && prev.data !== undefined) {
          // Keep last good frame; no stale banner flash on a blip.
          return prev;
        }
        return {
          status: "error",
          error,
          data: cached?.data,
          fetchedAt: cached?.fetchedAt,
          stale: true,
        };
      });
    }
    // deps intentionally drive reload identity for route params etc.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { state, reload };
}
