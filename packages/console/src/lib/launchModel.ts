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
