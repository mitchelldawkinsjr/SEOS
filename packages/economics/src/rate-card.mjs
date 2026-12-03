/**
 * API-equivalent dollar estimates for subscription runs that report tokens but no cash.
 * Rates are posted public list prices ($ / 1M tokens, short-context standard) for the
 * matrix model families — illustrative, not invoices.
 *
 * Sources (checked 2026-12-03):
 * - Anthropic Claude Opus 5.5 / Sonnet 5.5: platform.claude.com pricing
 * - OpenAI GPT-6.2 Astra / Sol: developers.openai.com pricing
 * - OpenAI Codex (gpt-5.3-codex / gpt-5.2): developers.openai.com pricing
 * - Z.AI GLM-5.3 / GLM-5.3-Flash: docs.z.ai pricing
 * - DeepSeek Flash: api-docs.deepseek.com pricing (peak cache-miss / output)
 */

/** @typedef {{ match: RegExp, inPerM: number, outPerM: number, cachePerM?: number, label: string }} RateRow */

/** @type {RateRow[]} */
export const API_EQUIVALENT_RATES = [
  // Most-specific first.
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
  // OpenCode Go with unknown model id — cheap proxy only.
  { match: /opencode-go|opencode\//i, inPerM: 0.15, outPerM: 0.5, cachePerM: 0.03, label: "OpenCode Go proxy" },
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
