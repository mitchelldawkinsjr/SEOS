/** ChatGPT Plus / Codex catalog (owner spending matrix). */
export const CHATGPT_PLUS_CATALOG = Object.freeze({
  "GPT-6.2 Astra": {
    roleHints: ["Complex architect"],
    preferredIds: ["gpt-6.2-astra", "gpt-6.2", "gpt-5.6-luna"],
    funding: "ChatGPT Plus",
    paid: false,
  },
  "GPT-6.2 Sol": {
    roleHints: ["Architect"],
    preferredIds: ["gpt-6.2-sol", "gpt-6.2", "gpt-5.6-luna"],
    funding: "ChatGPT Plus",
    paid: false,
  },
  // Backward-compatible aliases → Sol (routine architecture).
  "GPT-6.2": {
    roleHints: ["Architect"],
    preferredIds: ["gpt-6.2-sol", "gpt-6.2", "gpt-5.6-luna"],
    funding: "ChatGPT Plus",
    paid: false,
  },
  Codex: {
    roleHints: ["Architect"],
    preferredIds: ["gpt-6.2-sol", "codex", "gpt-6.2"],
    funding: "ChatGPT Plus",
    paid: false,
  },
});

const LABEL_ALIASES = Object.freeze({
  "GPT-6.2 / Codex": "GPT-6.2 Sol",
  "GPT-6.2 Astra": "GPT-6.2 Astra",
  "GPT-6.2 Sol": "GPT-6.2 Sol",
});

export function listCodexCatalogEntries() {
  return Object.entries(CHATGPT_PLUS_CATALOG).map(([label, meta]) => ({
    label,
    ...meta,
  }));
}

export function resolveCodexModel({ label, model } = {}) {
  if (model) {
    const m = String(model);
    const ordered = ["GPT-6.2 Astra", "GPT-6.2 Sol", "GPT-6.2", "Codex"];
    // Exact primary id or label first (keeps Astra vs Sol distinct).
    for (const lab of ordered) {
      const meta = CHATGPT_PLUS_CATALOG[lab];
      if (meta.preferredIds[0] === m || m === lab) {
        return {
          ok: true,
          label: lab,
          modelId: meta.preferredIds[0],
          funding: meta.funding,
          source: "explicit",
        };
      }
    }
    // Shared fallbacks (gpt-6.2, luna, …) default to Sol — not Astra.
    for (const lab of ["GPT-6.2 Sol", "GPT-6.2", "Codex"]) {
      const meta = CHATGPT_PLUS_CATALOG[lab];
      if (meta.preferredIds.includes(m)) {
        return {
          ok: true,
          label: lab,
          modelId: meta.preferredIds[0],
          funding: meta.funding,
          source: "explicit",
        };
      }
    }
    return { ok: false, code: "unknown_model", message: `Not a ChatGPT Plus model: ${m}` };
  }
  const raw = String(label || "GPT-6.2 Sol");
  const key = LABEL_ALIASES[raw] || raw;
  const entry = CHATGPT_PLUS_CATALOG[key];
  if (!entry) {
    return { ok: false, code: "unknown_label", message: `Unknown ChatGPT Plus label: ${label}` };
  }
  return {
    ok: true,
    label: key,
    modelId: entry.preferredIds[0],
    funding: entry.funding,
    source: "preferred",
  };
}

export function isChatGptPlusLabel(label = "") {
  const raw = String(label || "");
  return Boolean(CHATGPT_PLUS_CATALOG[raw]) || Boolean(LABEL_ALIASES[raw]);
}
