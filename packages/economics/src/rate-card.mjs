/**
 * API-equivalent dollar estimates for subscription runs that report tokens but no cash.
 * These are list-rate illustrations for matrix performance — not invoices.
 */

/** @typedef {{ match: RegExp, inPerM: number, outPerM: number, cachePerM?: number, label: string }} RateRow */

/** @type {RateRow[]} */
export const API_EQUIVALENT_RATES = [
  { match: /opus/i, inPerM: 15, outPerM: 75, label: "Opus list" },
  { match: /sonnet/i, inPerM: 3, outPerM: 15, label: "Sonnet list" },
  { match: /astra|o3/i, inPerM: 10, outPerM: 40, label: "Astra API-eq" },
  { match: /sol|codex|gpt-6|gpt-4|gpt-5/i, inPerM: 1.75, outPerM: 14, label: "Sol/Codex API-eq" },
  { match: /glm/i, inPerM: 0.5, outPerM: 1.8, label: "GLM API-eq" },
  { match: /deepseek/i, inPerM: 0.14, outPerM: 0.28, label: "DeepSeek API-eq" },
  { match: /opencode-go|opencode\//i, inPerM: 0.4, outPerM: 1.2, label: "OpenCode Go API-eq" },
];

export function matchRateCard(modelId) {
  const id = String(modelId || "");
  if (!id) return null;
  return API_EQUIVALENT_RATES.find((r) => r.match.test(id)) || null;
}

/**
 * @param {string | null | undefined} modelId
 * @param {{ inputTotal?: number | null, uncachedInput?: number | null, cacheRead?: number | null, output?: number | null }} tokens
 * @returns {{ micros: number, label: string, inPerM: number, outPerM: number } | null}
 */
export function estimateApiEquivalentMicros(modelId, tokens = {}) {
  const row = matchRateCard(modelId);
  if (!row) return null;
  const uncached =
    tokens.uncachedInput != null
      ? Number(tokens.uncachedInput)
      : tokens.inputTotal != null && tokens.cacheRead != null
        ? Math.max(0, Number(tokens.inputTotal) - Number(tokens.cacheRead))
        : Number(tokens.inputTotal) || 0;
  const cacheRead = Number(tokens.cacheRead) || 0;
  const output = Number(tokens.output) || 0;
  if (!Number.isFinite(uncached + cacheRead + output) || uncached + cacheRead + output <= 0) {
    return null;
  }
  const cachePerM = row.cachePerM != null ? row.cachePerM : row.inPerM * 0.1;
  const dollars =
    (uncached / 1e6) * row.inPerM +
    (cacheRead / 1e6) * cachePerM +
    (output / 1e6) * row.outPerM;
  return {
    micros: Math.max(0, Math.round(dollars * 1e6)),
    label: row.label,
    inPerM: row.inPerM,
    outPerM: row.outPerM,
  };
}
