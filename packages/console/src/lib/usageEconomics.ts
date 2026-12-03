import type { UsageSlice } from "../api/types";

type RateRow = {
  match: RegExp;
  inPerM: number;
  outPerM: number;
  cachePerM?: number;
  label: string;
};

/** Posted list rates mirrored from `@seos/economics` rate-card — API-equivalent only. */
const API_EQUIVALENT_RATES: RateRow[] = [
  { match: /opus/i, inPerM: 4, outPerM: 20, cachePerM: 0.2, label: "Opus 5.5 list" },
  { match: /sonnet/i, inPerM: 2, outPerM: 10, cachePerM: 0.1, label: "Sonnet 5.5 list" },
  { match: /astra/i, inPerM: 8, outPerM: 40, cachePerM: 0.4, label: "GPT-6.2 Astra list" },
  { match: /\bo3\b/i, inPerM: 2, outPerM: 8, cachePerM: 0.5, label: "o3 list" },
  { match: /sol/i, inPerM: 2, outPerM: 10, cachePerM: 0.1, label: "GPT-6.2 Sol list" },
  { match: /codex/i, inPerM: 1.75, outPerM: 14, cachePerM: 0.175, label: "Codex list" },
  { match: /gpt-5|gpt-4/i, inPerM: 1.25, outPerM: 10, cachePerM: 0.125, label: "GPT-5 list" },
  { match: /glm[-_.]?5\.3[-_.]?flash|glm[-_.]?flash/i, inPerM: 0.15, outPerM: 0.5, cachePerM: 0.03, label: "GLM Flash list" },
  { match: /glm/i, inPerM: 1.4, outPerM: 4.4, cachePerM: 0.26, label: "GLM-5.3 list" },
  { match: /deepseek[-_.]?flash|deepseek[-_.]?v4[-_.]?flash/i, inPerM: 0.3, outPerM: 1.2, cachePerM: 0.006, label: "DeepSeek Flash list" },
  { match: /deepseek/i, inPerM: 0.27, outPerM: 1.1, cachePerM: 0.07, label: "DeepSeek V3 list" },
  { match: /opencode-go|opencode\//i, inPerM: 0.15, outPerM: 0.5, cachePerM: 0.03, label: "OpenCode Go proxy" },
];

export function estimateApiEquivalentMicros(
  modelId: string | null | undefined,
  tokens: {
    inputTokens?: number | null;
    cacheReadTokens?: number | null;
    outputTokens?: number | null;
  },
): { micros: number; label: string } | null {
  const id = String(modelId || "");
  const row = API_EQUIVALENT_RATES.find((r) => r.match.test(id));
  if (!row) return null;
  const input = Number(tokens.inputTokens) || 0;
  const cacheRead = Number(tokens.cacheReadTokens) || 0;
  const uncached = Math.max(0, input - cacheRead);
  const output = Number(tokens.outputTokens) || 0;
  if (uncached + cacheRead + output <= 0) return null;
  const cachePerM = row.cachePerM != null ? row.cachePerM : row.inPerM * 0.1;
  const dollars =
    (uncached / 1e6) * row.inPerM +
    (cacheRead / 1e6) * cachePerM +
    (output / 1e6) * row.outPerM;
  return { micros: Math.max(0, Math.round(dollars * 1e6)), label: row.label };
}

/** Prefer a real estimate; fill rate-card when the provider reported nothing useful. */
export function effectiveEstimateMicros(slice: UsageSlice): {
  micros: number | null;
  source: "reported" | "rate-card" | "unknown";
  rateLabel?: string;
} {
  const reported = slice.estimatedCostMicros;
  const hasTokens =
    (slice.inputTokens != null && slice.inputTokens > 0) ||
    (slice.outputTokens != null && slice.outputTokens > 0);
  if (reported != null && reported > 0) {
    return { micros: reported, source: "reported" };
  }
  if (hasTokens) {
    const card = estimateApiEquivalentMicros(slice.modelId, slice);
    if (card) return { micros: card.micros, source: "rate-card", rateLabel: card.label };
  }
  return { micros: null, source: "unknown" };
}

export type UsageBucket = {
  key: string;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  estimatedMicros: number;
  actualMicros: number;
  estimatedKnown: boolean;
  actualKnown: boolean;
};

function addToBucket(map: Map<string, UsageBucket>, key: string, slice: UsageSlice) {
  const cur: UsageBucket = map.get(key) || {
    key,
    runs: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    estimatedMicros: 0,
    actualMicros: 0,
    estimatedKnown: false,
    actualKnown: false,
  };
  cur.runs += 1;
  cur.inputTokens += Number(slice.inputTokens) || 0;
  cur.outputTokens += Number(slice.outputTokens) || 0;
  cur.cacheReadTokens += Number(slice.cacheReadTokens) || 0;
  const est = effectiveEstimateMicros(slice);
  if (est.micros != null) {
    cur.estimatedMicros += est.micros;
    cur.estimatedKnown = true;
  }
  if (slice.actualCostMicros != null) {
    cur.actualMicros += slice.actualCostMicros;
    cur.actualKnown = true;
  }
  map.set(key, cur);
}

export function rollupUsage(slices: UsageSlice[]) {
  const byModel = new Map<string, UsageBucket>();
  const byProvider = new Map<string, UsageBucket>();
  const byRole = new Map<string, UsageBucket>();
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let estimatedMicros = 0;
  let actualMicros = 0;
  let estimatedKnown = false;
  let actualKnown = false;

  for (const s of slices) {
    inputTokens += Number(s.inputTokens) || 0;
    outputTokens += Number(s.outputTokens) || 0;
    cacheReadTokens += Number(s.cacheReadTokens) || 0;
    cacheWriteTokens += Number(s.cacheWriteTokens) || 0;
    const est = effectiveEstimateMicros(s);
    if (est.micros != null) {
      estimatedMicros += est.micros;
      estimatedKnown = true;
    }
    if (s.actualCostMicros != null) {
      actualMicros += s.actualCostMicros;
      actualKnown = true;
    }
    addToBucket(byModel, shortModel(s.modelId) || "unknown", s);
    addToBucket(byProvider, s.provider || "unknown", s);
    addToBucket(byRole, s.role || s.usageClass || "unknown", s);
  }

  const sortBuckets = (m: Map<string, UsageBucket>) =>
    [...m.values()].sort((a, b) => b.runs - a.runs || b.estimatedMicros - a.estimatedMicros);

  return {
    runs: slices.length,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    estimatedMicros: estimatedKnown ? estimatedMicros : null,
    actualMicros: actualKnown ? actualMicros : null,
    byModel: sortBuckets(byModel),
    byProvider: sortBuckets(byProvider),
    byRole: sortBuckets(byRole),
  };
}

export function shortModel(modelId: string | null | undefined): string {
  if (!modelId) return "";
  const s = String(modelId);
  const slash = s.lastIndexOf("/");
  return slash >= 0 ? s.slice(slash + 1) : s;
}

export function sharePct(part: number, whole: number): number {
  if (!whole) return 0;
  return Math.round((1000 * part) / whole) / 10;
}

export const MATRIX_FLOOR = [
  {
    provider: "OpenCode Go",
    floorUsd: 10,
    models: "GLM 5.3 · DeepSeek Flash",
    match: /opencode go/i,
  },
  {
    provider: "Claude Pro",
    floorUsd: 20,
    models: "Sonnet 5.5 · Opus 5.5",
    match: /claude/i,
  },
  {
    provider: "ChatGPT Plus",
    floorUsd: 20,
    models: "GPT-6.2 Sol · GPT-6.2 Astra · Codex",
    match: /chatgpt|plus/i,
  },
] as const;
