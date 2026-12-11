import { loadOwnerBudgetPolicy, loadCapabilityRegistry } from "@seos/economics";

// Routing settings only: the owner budget and capability admission remain separate.
const PROVIDERS = { opencode: "OpenCode Go", claude: "Claude Pro", codex: "ChatGPT Plus", cursor: "Cursor Pro+" };
const EXTRA_ROWS = [
  { role: "Complex verification author", preferredModel: "Composer", provider: "Cursor Pro+", notes: "Explicit daily/complex verification." },
  { role: "Escalation step 1", preferredModel: "Composer", provider: "Cursor Pro+", notes: "First rejected review or second failed implementation run on a Flash-first stream." },
  { role: "Escalation step 2", preferredModel: "Sonnet 5.5", provider: "Claude Pro", notes: "Next step after Composer, or first repair for a critical stream with a stronger starting model." },
];

function catalog() {
  const registry = loadCapabilityRegistry();
  const options = new Map();
  for (const route of registry.routes) {
    const provider = PROVIDERS[route.harness];
    if (!provider || !route.enabled || route.paid || !route.label || ["GPT-6.2", "Codex"].includes(route.label)) continue;
    options.set(route.label, { label: route.label, provider });
  }
  return [...options.values()];
}

export function modelMatrixSettings({ overrides = {}, revision = 0, updatedAt = null } = {}) {
  const options = catalog();
  const rows = [...loadOwnerBudgetPolicy().agentRouting.filter((r) => r.role !== "Implementation and review" && r.role !== "Testing / documentation"), ...EXTRA_ROWS].map((row) => {
    const editable = options.some((o) => o.label === row.preferredModel && o.provider === row.provider);
    const selected = editable && options.find((o) => o.label === overrides[row.role]);
    return {
      role: row.role,
      label: selected ? selected.label : row.preferredModel,
      provider: selected ? selected.provider : row.provider,
      defaultLabel: row.preferredModel,
      editable,
      notes: row.notes || "",
    };
  });
  // Composer rows run GLM 5.3 unless Cursor is live (see cursorFallback in scheduler.mjs).
  return { rows, options, overrides, revision, updatedAt, cursorLive: process.env.SEOS_V2_CURSOR_LIVE === "1", cursorFallbackLabel: "GLM 5.3" };
}

export function validateModelMatrixOverrides(overrides) {
  const invalid = (message) => Object.assign(new Error(message), { status: 400, code: "invalid_model_matrix" });
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) throw invalid("overrides must be an object");
  const { rows, options } = modelMatrixSettings();
  const next = Object.create(null);
  for (const [role, label] of Object.entries(overrides)) {
    if (!rows.some((r) => r.role === role && r.editable)) throw invalid("Not an editable model role: " + role);
    if (!options.some((o) => o.label === label)) throw invalid("Not an enabled subscription model: " + String(label));
    if (rows.find((r) => r.role === role).defaultLabel !== label) next[role] = label;
  }
  return next;
}

// A validated selection maps a label to its approved provider, not an arbitrary model id.
export function applyModelMatrix(intent, overrides = {}, key = intent.role) {
  if (!Object.prototype.hasOwnProperty.call(overrides || {}, key)) return intent;
  const selected = catalog().find((o) => o.label === overrides[key]);
  return selected ? { ...intent, label: selected.label, provider: selected.provider } : intent;
}
