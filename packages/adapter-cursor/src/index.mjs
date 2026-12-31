/**
 * SEOS V2 Cursor adapter: Composer as a local Cursor agent working in the worker's worktree.
 * Runs bill to the Cursor plan (Pro+ included usage). The worker commits, verifies and opens
 * the PR exactly as for the other harnesses.
 */

export const CURSOR_CATALOG = Object.freeze({
  Composer: { modelId: "composer-2.5", funding: "Cursor Pro+", paid: false },
  "Composer Fast": { modelId: "composer-2.5-fast", funding: "Cursor Pro+", paid: false },
});

/** Cursor usage cap or 429: park, don't retry. */
export const CURSOR_LIMIT =
  /\b(usage|rate)[ -]limit|limit (reached|exceeded)|quota (exceeded|exhausted|reached)|too many requests|\b429\b/i;

export function resolveCursorModel({ label, model } = {}) {
  if (model) {
    const hit = Object.entries(CURSOR_CATALOG).find(([, m]) => m.modelId === String(model));
    if (!hit) return { ok: false, code: "unknown_model", message: `Not a Cursor model: ${model}` };
    return { ok: true, label: hit[0], modelId: hit[1].modelId, funding: hit[1].funding, source: "explicit" };
  }
  const key = String(label || "Composer");
  const entry = CURSOR_CATALOG[key];
  if (!entry) return { ok: false, code: "unknown_label", message: `Unknown Cursor label: ${label}` };
  return { ok: true, label: key, modelId: entry.modelId, funding: entry.funding, source: "preferred" };
}

/** Map an SDK error (or failed run) to the worker's codes. */
export function cursorLaunchFailure(err) {
  const message = String(err?.message || err || "cursor run failed");
  const name = String(err?.constructor?.name || err?.name || "");
  if (name === "RateLimitError" || err?.status === 429 || CURSOR_LIMIT.test(message)) {
    return { ok: false, code: "rate_limited", message };
  }
  if (name === "AuthenticationError" || err?.status === 401) {
    return { ok: false, code: "cursor_auth", unsupported: true, message };
  }
  return { ok: false, code: "launch_failed", message };
}

async function defaultSdk() {
  return import("@cursor/sdk");
}

export function createCursorAdapter({
  live = process.env.SEOS_V2_CURSOR_LIVE === "1",
  apiKey = process.env.CURSOR_API_KEY,
  /** Injected in tests; resolves to the `@cursor/sdk` module shape ({ Agent }). */
  loadSdk = defaultSdk,
} = {}) {
  const byCorrelation = new Map();

  return {
    name: "cursor",
    funding: "Cursor Pro+",

    async capabilities() {
      return {
        idempotentStart: true,
        lookup: true,
        catalog: Object.keys(CURSOR_CATALOG),
        liveAuthorized: Boolean(live && apiKey),
        subscription: "Cursor Pro+",
        installed: Boolean(apiKey),
        paidRoutesAuthorized: false,
        bedrockRoutesAuthorized: false,
      };
    },

    async resolveModel({ label, model } = {}) {
      return resolveCursorModel({ label: label || "Composer", model });
    },

    async lookup(correlationId) {
      return byCorrelation.get(correlationId) || { ok: false, code: "not_found" };
    },

    async start(intent, correlationId) {
      if (byCorrelation.has(correlationId)) return byCorrelation.get(correlationId);
      if (!apiKey) {
        return { ok: false, code: "cursor_not_configured", unsupported: true, message: "Set CURSOR_API_KEY for Cursor runs" };
      }
      if (!live) {
        return { ok: false, code: "live_disabled", unsupported: true, message: "Set SEOS_V2_CURSOR_LIVE=1 for Cursor runs" };
      }
      const resolved = resolveCursorModel({ label: intent?.label || "Composer", model: intent?.model });
      if (!resolved.ok) return { ...resolved, unsupported: true };
      const cwd = intent?.cwd || intent?.workdir;
      if (!cwd) return { ok: false, code: "launch_failed", message: "Cursor runs need the worktree (intent.cwd)" };

      let run;
      try {
        const { Agent } = await loadSdk();
        const agent = await Agent.create({
          apiKey,
          model: { id: resolved.modelId },
          name: `SEOS ${intent?.workstreamKey || correlationId}`,
          local: { cwd },
          idempotencyKey: correlationId,
        });
        run = await agent.send(intent?.prompt || "SEOS Cursor workstream: reply with exactly: ok");
        const timeoutMs = Number(intent?.timeoutMs || 1_800_000);
        let timer;
        const result = await Promise.race([
          run.wait(),
          new Promise((resolve) => { timer = setTimeout(() => resolve({ status: "timeout" }), timeoutMs); }),
        ]).finally(() => clearTimeout(timer));
        if (result.status === "timeout") {
          await run.cancel().catch(() => {});
          return { ok: false, code: "timeout", message: `cursor run timed out after ${timeoutMs}ms`, runRef: run.id };
        }
        if (result.status !== "finished") {
          return { ...cursorLaunchFailure(result.result || `cursor run ${result.status}`), runRef: run.id };
        }
        const out = {
          ok: true,
          runRef: run.id,
          sessionRef: agent.agentId || null,
          // The SDK launch path always creates a new agent; no format-only resume.
          reviewResumeVerified: false,
          correlationId,
          model: resolved.modelId,
          label: resolved.label,
          funding: "Cursor Pro+",
          result: String(result.result || "").slice(0, 4000),
          // shortcut: the SDK reports no token usage; Cursor's dashboard has it. Add when the SDK exposes it.
          usage: null,
          harness: "cursor",
        };
        byCorrelation.set(correlationId, out);
        return out;
      } catch (err) {
        return { ...cursorLaunchFailure(err), ...(run?.id ? { runRef: run.id } : {}) };
      }
    },
  };
}
