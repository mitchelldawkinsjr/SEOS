/**
 * Owner spending-matrix runtime: route by role/provider across
 * OpenCode Go, Claude Pro, and ChatGPT Plus (Codex) harnesses.
 * Bedrock/metered stay fail-closed via economics admission.
 */
import { resolveRoleRoute, loadOwnerBudgetPolicy } from "@seos/economics";

function pickHarness({ role, label, provider, policy }) {
  const route = resolveRoleRoute(role, policy);
  const prov = String(provider || route?.provider || "").toLowerCase();
  const lab = String(label || route?.preferredModel || "");

  if (prov.includes("bedrock") || lab.toLowerCase().includes("ergo")) {
    return { harness: "bedrock", label: lab || "Ergo", provider: "Amazon Bedrock" };
  }
  if (prov.includes("metered") || lab.toLowerCase().includes("best available")) {
    return { harness: "metered", label: lab, provider: "Metered API reserve" };
  }
  if (prov.includes("cursor") || lab.includes("Composer")) {
    return { harness: "cursor", label: lab.includes("Fast") ? "Composer Fast" : "Composer", provider: "Cursor Pro+" };
  }
  if (
    prov.includes("claude") ||
    lab === "Sonnet 5.5" ||
    lab === "Opus 5.5" ||
    lab.includes("Sonnet") ||
    lab.includes("Opus")
  ) {
    return {
      harness: "claude",
      label: lab.includes("Opus") ? "Opus 5.5" : "Sonnet 5.5",
      provider: "Claude Pro",
    };
  }
  if (
    prov.includes("chatgpt") ||
    prov.includes("openai") ||
    lab.includes("GPT-6.2") ||
    lab === "Codex" ||
    lab.includes("Codex") ||
    lab.includes("Astra") ||
    lab.includes("Sol")
  ) {
    let gptLabel = "GPT-6.2 Sol";
    if (lab.includes("Astra")) gptLabel = "GPT-6.2 Astra";
    else if (lab.includes("Codex") && !lab.includes("GPT")) gptLabel = "Codex";
    else if (lab.includes("Sol") || lab.includes("GPT-6.2") || lab.includes("Codex")) {
      gptLabel = "GPT-6.2 Sol";
    }
    return { harness: "codex", label: gptLabel, provider: "ChatGPT Plus" };
  }
  // Default OpenCode Go everyday
  if (lab === "GLM 5.3") {
    return { harness: "opencode", label: lab, provider: "OpenCode Go" };
  }
  if (lab.includes("DeepSeek")) {
    return { harness: "opencode", label: "DeepSeek Flash", provider: "OpenCode Go" };
  }
  return {
    harness: "opencode",
    label: "DeepSeek Flash",
    provider: "OpenCode Go",
  };
}

export async function createMatrixRuntimeAdapter({
  liveOpenCode = process.env.SEOS_V2_OPENCODE_LIVE === "1",
  liveClaude = process.env.SEOS_V2_CLAUDE_LIVE === "1",
  liveCodex = process.env.SEOS_V2_CODEX_LIVE === "1",
  liveCursor = process.env.SEOS_V2_CURSOR_LIVE === "1",
  policy = null,
  /** Optional CLI runners for live stdout tee (Mac worker → Runtime stream). */
  runners = null,
} = {}) {
  const ownerPolicy = policy || loadOwnerBudgetPolicy();
  const { createOpenCodeAdapter } = await import("@seos/adapter-opencode");
  const { createClaudeAdapter } = await import("@seos/adapter-claude");
  const { createCodexAdapter } = await import("@seos/adapter-codex");
  const { createCursorAdapter } = await import("@seos/adapter-cursor");

  const opencode = createOpenCodeAdapter({
    live: liveOpenCode,
    ...(runners?.opencode ? { runner: runners.opencode } : {}),
  });
  const claude = createClaudeAdapter({
    live: liveClaude,
    ...(runners?.claude ? { runner: runners.claude } : {}),
  });
  const codex = createCodexAdapter({
    live: liveCodex,
    ...(runners?.codex ? { runner: runners.codex } : {}),
  });

  const cursor = createCursorAdapter({ live: liveCursor });

  function adapterFor(harness) {
    if (harness === "cursor") return cursor;
    if (harness === "claude") return claude;
    if (harness === "codex") return codex;
    return opencode;
  }

  return {
    name: "matrix",
    adapters: { opencode, claude, codex, cursor },

    async capabilities() {
      const [oc, cl, cx, cu] = await Promise.all([
        opencode.capabilities(),
        claude.capabilities(),
        codex.capabilities(),
        cursor.capabilities(),
      ]);
      return {
        matrix: true,
        ownerBudgetTitle: ownerPolicy.title,
        opencode: oc,
        claude: cl,
        codex: cx,
        cursor: cu,
        liveAuthorized: Boolean(oc.liveAuthorized || cl.liveAuthorized || cx.liveAuthorized || cu.liveAuthorized),
        paidRoutesAuthorized: false,
        bedrockRoutesAuthorized: false,
      };
    },

    async start(intent, correlationId) {
      const pick = pickHarness({
        role: intent?.role,
        label: intent?.label,
        provider: intent?.provider,
        policy: ownerPolicy,
      });
      if (pick.harness === "bedrock" || pick.harness === "metered") {
        return {
          ok: false,
          code: pick.harness === "bedrock" ? "bedrock_disabled" : "metered_reserve_disabled",
          unsupported: true,
          message: `${pick.provider} is OFF in owner matrix until explicitly enabled`,
          pick,
        };
      }
      const adapter = adapterFor(pick.harness);
      return adapter.start(
        {
          ...intent,
          label: pick.label,
          provider: pick.provider,
        },
        correlationId
      );
    },

    async lookup(correlationId) {
      for (const a of [opencode, claude, codex, cursor]) {
        if (typeof a.lookup === "function") {
          const hit = await a.lookup(correlationId);
          if (hit?.ok) return hit;
        }
      }
      return { ok: false, code: "not_found" };
    },

    async resolveModel(input = {}) {
      const pick = pickHarness({
        role: input.role,
        label: input.label,
        provider: input.provider,
        policy: ownerPolicy,
      });
      if (pick.harness === "bedrock" || pick.harness === "metered") {
        return { ok: false, code: "route_disabled", message: `${pick.provider} disabled` };
      }
      return adapterFor(pick.harness).resolveModel({
        ...input,
        label: pick.label,
      });
    },
  };
}

export { pickHarness };
