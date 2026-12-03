/** Claude Pro subscription catalog (owner spending matrix). */
export const CLAUDE_PRO_CATALOG = Object.freeze({
  "Sonnet 5.5": {
    roleHints: ["Implementation and review"],
    preferredIds: ["sonnet", "claude-sonnet-5-5"],
    funding: "Claude Pro",
    paid: false, // subscription floor, not metered
  },
  "Opus 5.5": {
    roleHints: ["Implementation and review"],
    preferredIds: ["opus", "claude-opus-5-5"],
    funding: "Claude Pro",
    paid: false,
  },
});

export function listClaudeCatalogEntries() {
  return Object.entries(CLAUDE_PRO_CATALOG).map(([label, meta]) => ({
    label,
    ...meta,
  }));
}

export function resolveClaudeModel({ label, model } = {}) {
  if (model) {
    const m = String(model);
    for (const [lab, meta] of Object.entries(CLAUDE_PRO_CATALOG)) {
      if (meta.preferredIds.includes(m) || m === lab) {
        return { ok: true, label: lab, modelId: meta.preferredIds[0], funding: meta.funding, source: "explicit" };
      }
    }
    if (m === "sonnet" || m === "opus") {
      const lab = m === "sonnet" ? "Sonnet 5.5" : "Opus 5.5";
      return { ok: true, label: lab, modelId: m, funding: "Claude Pro", source: "alias" };
    }
    return { ok: false, code: "unknown_model", message: `Not a Claude Pro model: ${m}` };
  }
  const entry = CLAUDE_PRO_CATALOG[label];
  if (!entry) {
    return { ok: false, code: "unknown_label", message: `Unknown Claude Pro label: ${label}` };
  }
  return {
    ok: true,
    label,
    modelId: entry.preferredIds[0],
    funding: entry.funding,
    source: "preferred",
  };
}

export function isClaudeProLabel(label = "") {
  return Boolean(CLAUDE_PRO_CATALOG[label]);
}
