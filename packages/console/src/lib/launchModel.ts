/** Resolve display model for a remote launch when known. */

export type LaunchModelSource = {
  intent?: Record<string, unknown> | null;
  result?: Record<string, unknown> | null;
};

function shortId(model: string): string {
  const parts = String(model).split("/");
  return parts[parts.length - 1] || model;
}

/**
 * Prefer bound/result model; else matrix selection from intent (label + provider).
 */
export function resolveLaunchModel(row: LaunchModelSource | null | undefined): {
  model: string | null;
  selected: string | null;
  actual: string | null;
  source: "result" | "intent" | null;
} {
  if (!row) {
    return { model: null, selected: null, actual: null, source: null };
  }
  const intent = (row.intent || {}) as Record<string, unknown>;
  const result = (row.result || {}) as Record<string, unknown>;

  const actualRaw =
    result.model != null && String(result.model).trim()
      ? String(result.model).trim()
      : null;
  const actual = actualRaw ? shortId(actualRaw) : null;

  const label =
    intent.label != null && String(intent.label).trim()
      ? String(intent.label).trim()
      : null;
  const provider =
    intent.provider != null && String(intent.provider).trim()
      ? String(intent.provider).trim()
      : null;
  const selected = label
    ? provider
      ? `${label} · ${provider}`
      : label
    : provider;

  if (actual) {
    return { model: actual, selected, actual, source: "result" };
  }
  if (selected) {
    return { model: selected, selected, actual: null, source: "intent" };
  }
  return { model: null, selected: null, actual: null, source: null };
}

/** Best launch row to annotate a worker card: active claim, else latest done. */
export function launchForWorker<T extends { claimedBy?: string | null; state?: string }>(
  workerId: string,
  launches: T[],
): T | undefined {
  const mine = launches.filter((row) => row.claimedBy === workerId);
  return (
    mine.find((row) => row.state === "claimed") ||
    mine.find((row) => row.state === "done") ||
    mine[0]
  );
}

/** Best launch tee for a workstream: claimed first, else newest matching id/key. */
export function launchForWorkstream<
  T extends {
    workstreamId?: string;
    state?: string;
    intent?: Record<string, unknown> | null;
    updatedAt?: string;
    createdAt?: string;
  },
>(
  ws: { id: string; key?: string | null },
  launches: T[],
): T | undefined {
  const key = String(ws.key || "").trim();
  const mine = launches.filter((row) => {
    if (row.workstreamId && row.workstreamId === ws.id) return true;
    const intentKey = String(
      (row.intent as { workstreamKey?: string } | null | undefined)?.workstreamKey || "",
    ).trim();
    return Boolean(key && intentKey && intentKey === key);
  });
  if (!mine.length) return undefined;
  // A live claim wins; otherwise the newest run, whatever its outcome.
  const rank = (s?: string) => (s === "claimed" ? 0 : 1);
  return [...mine].sort((a, b) => {
    const byState = rank(a.state) - rank(b.state);
    if (byState !== 0) return byState;
    return String(b.updatedAt || b.createdAt || "").localeCompare(
      String(a.updatedAt || a.createdAt || ""),
    );
  })[0];
}
