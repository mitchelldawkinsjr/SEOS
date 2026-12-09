/**
 * OpenCode Go everyday models (owner matrix) + free harness fallbacks.
 * Go subscription model IDs appear in `opencode models` only after `opencode auth login`.
 */
export const OPENCODE_GO_CATALOG = Object.freeze({
  "GLM 5.3": {
    roleHints: ["Higher-risk implementation"],
    preferredIds: [
      "opencode-go/glm-5.3",
      "opencode-go/glm-5.3-flash",
      "opencode/glm-5.3",
      "glm-5.3",
    ],
    fallbackFreeId: "opencode/big-pickle",
    funding: "OpenCode Go",
    paid: false,
  },
  "DeepSeek Flash": {
    roleHints: ["Coordinator", "Routine implementation", "Daily implementation", "Verification author", "Frontend engineer", "Backend engineer", "Testing / documentation", "Testing", "Documentation"],
    preferredIds: [
      "opencode-go/deepseek-v4.1-flash",
      "opencode/deepseek-v4.1-flash",
      "opencode/deepseek-flash",
      "deepseek-v4.1-flash",
    ],
    fallbackFreeId: "opencode/deepseek-v4.1-flash-free",
    funding: "OpenCode Go",
    paid: false,
    // Go DeepSeek is hosted outside EU/US — OpenCode Console → Privacy → Regions → Global
    regionGate: "global",
  },
});

export const FREE_HARNESS_MODELS = Object.freeze([
  "opencode/big-pickle",
  "opencode/deepseek-v4.1-flash-free",
]);

export function listCatalogEntries() {
  return Object.entries(OPENCODE_GO_CATALOG).map(([label, meta]) => ({
    label,
    ...meta,
  }));
}

/** Pick a runnable model id from preferred list ∩ available, else free fallback. */
export function resolveOpenCodeModel({
  label,
  availableModels = [],
  allowFallbackFree = true,
} = {}) {
  const entry = OPENCODE_GO_CATALOG[label];
  if (!entry) {
    return {
      ok: false,
      code: "unknown_label",
      message: `Unknown OpenCode Go label: ${label}`,
    };
  }
  const available = new Set(availableModels);
  const preferredHit = entry.preferredIds.find((id) => available.has(id));
  if (preferredHit) {
    return {
      ok: true,
      label,
      modelId: preferredHit,
      funding: entry.funding,
      source: "preferred",
      goAuthLikely: true,
    };
  }
  if (allowFallbackFree && entry.fallbackFreeId) {
    const freeOk =
      available.size === 0 || available.has(entry.fallbackFreeId);
    if (freeOk || available.size === 0) {
      return {
        ok: true,
        label,
        modelId: entry.fallbackFreeId,
        funding: entry.funding,
        source: "fallback_free",
        goAuthLikely: false,
        notes:
          "OpenCode Go preferred id not visible — using free harness until `opencode auth login` for Go.",
      };
    }
  }
  return {
    ok: false,
    code: "model_unavailable",
    message: `No preferred or fallback model available for ${label}`,
    preferredIds: entry.preferredIds,
    fallbackFreeId: entry.fallbackFreeId,
  };
}

export function resolveModelForRole(role, availableModels = []) {
  const normalized = String(role || "").toLowerCase();
  for (const [label, meta] of Object.entries(OPENCODE_GO_CATALOG)) {
    if (meta.roleHints.some((h) => h.toLowerCase() === normalized)) {
      return resolveOpenCodeModel({ label, availableModels });
    }
  }
  // Default everyday implementation is Flash-first.
  return resolveOpenCodeModel({ label: "DeepSeek Flash", availableModels });
}

export function isOpenCodeGoOrFreeModel(modelId = "") {
  const m = String(modelId);
  if (FREE_HARNESS_MODELS.includes(m)) return true;
  if (m.startsWith("opencode-go/")) return true;
  if (m.startsWith("opencode/") && m.includes("-free")) return true;
  for (const meta of Object.values(OPENCODE_GO_CATALOG)) {
    if (meta.preferredIds.includes(m) || meta.fallbackFreeId === m) return true;
  }
  return false;
}

export function isBlockedPaidProviderModel(modelId = "") {
  const m = String(modelId).toLowerCase();
  return (
    m.includes("bedrock") ||
    m.includes("anthropic.") ||
    m.includes("amazon.") ||
    m.includes("ergo") ||
    m.includes("claude") ||
    m.startsWith("openai/") ||
    m.includes("gpt-")
  );
}
