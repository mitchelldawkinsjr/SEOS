/**
 * Cezar adapter pinned to cezar-run@0.20.0 (ADR 0002).
 * Live calls only when CEZAR_BASE_URL is reachable; otherwise fail closed.
 * Correlation idempotency/lookup is SEOS-owned (E12) — upstream does not index it.
 */
import { createFileCorrelationStore } from "./correlation-store.mjs";

export const CEZAR_PIN = Object.freeze({
  npm: "cezar-run@0.20.0",
  releaseUrl: "https://github.com/open-mercato/cezar/releases/tag/v0.20.0",
  commit: "2e6b2fd53c779f03d99cb81ffe0c579a53102ae3",
  apiPrefix: "/api/v1",
  docs: "https://github.com/open-mercato/cezar/blob/v0.20.0/docs/reference.md",
});

export function createCezarAdapter({
  baseUrl = process.env.CEZAR_BASE_URL || "",
  fetchImpl = globalThis.fetch,
  live = process.env.SEOS_V2_CEZAR_LIVE === "1",
  correlationStore = createFileCorrelationStore(
    process.env.CEZAR_CORRELATION_STORE || ""
  ),
} = {}) {
  const root = String(baseUrl || "").replace(/\/$/, "");
  const store = correlationStore || createFileCorrelationStore("");

  const blocked = async (method, code = "pinned_offline") => ({
    ok: false,
    code,
    unsupported: true,
    message: `Cezar ${method} blocked (pin ${CEZAR_PIN.npm}; set CEZAR_BASE_URL + SEOS_V2_CEZAR_LIVE=1)`,
    pin: CEZAR_PIN,
  });

  async function api(path, { method = "GET", body } = {}) {
    if (!root || !live) {
      return { ok: false, status: 0, error: "offline" };
    }
    try {
      const res = await fetchImpl(`${root}${CEZAR_PIN.apiPrefix}${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { raw: text };
      }
      return { ok: res.ok, status: res.status, json };
    } catch (err) {
      return { ok: false, status: 0, error: String(err?.message || err) };
    }
  }

  function remember(correlationId, out) {
    store.set(correlationId, out);
    return out;
  }

  return {
    name: "cezar",
    pin: CEZAR_PIN,
    correlationStoreKind: store.kind,

    async capabilities() {
      const health = await api("/health");
      const liveOk = Boolean(health.ok);
      return {
        pin: CEZAR_PIN,
        idempotentStart: true, // SEOS durable ledger
        lookup: true, // SEOS durable ledger
        upstreamCorrelationIdempotent: false,
        nativeDispatchInbox: liveOk ? "unknown" : false,
        messageAck: liveOk ? "unknown" : false,
        explicitModelAccount: liveOk,
        sandbox: liveOk,
        tokenBreakdown: liveOk ? "unknown" : false,
        quota: false,
        cancellation: liveOk,
        liveProbesAuthorized: liveOk,
        health: health.json || { error: health.error },
      };
    },

    async discoverProjects() {
      const res = await api("/projects");
      if (!res.ok) return blocked("discoverProjects", res.error || "http_error");
      return res.json;
    },

    async start(intent, correlationId) {
      const existing = store.get(correlationId);
      if (existing?.runRef) {
        return { ok: true, ...existing, reused: true };
      }
      if (!live || !root) return blocked("start");
      // Pin contract: POST /api/v1/runs requires `task` + exactly one of workflow|steps.
      const res = await api("/runs", {
        method: "POST",
        body: {
          task: intent?.prompt || intent?.task || "SEOS managed workstream",
          workflow: intent?.workflow || "quick-task",
          correlationId,
          workstreamId: intent?.workstreamId,
          // Prefer OpenCode when caller omits runner — Claude needs Cezar Settings auth.
          runner: intent?.runner || process.env.CEZAR_DEFAULT_RUNNER || "opencode",
          autonomous: Boolean(intent?.autonomous),
        },
      });
      if (!res.ok) {
        return {
          ok: false,
          code: "launch_failed",
          message: res.error || res.json?.error || `HTTP ${res.status}`,
          pin: CEZAR_PIN,
        };
      }
      const runRef = res.json?.id || res.json?.runId || res.json?.run?.id;
      if (!runRef) {
        return { ok: false, code: "E12", message: "Cezar start missing run id", launch_unknown: true };
      }
      return remember(correlationId, {
        ok: true,
        runRef: String(runRef),
        sessionRef: res.json?.steps?.[0]?.sessionId || res.json?.sessionId || null,
        correlationId,
        model: res.json?.model || res.json?.runner || null,
        status: res.json?.status || null,
        pin: CEZAR_PIN,
      });
    },

    async lookup(correlationId) {
      const existing = store.get(correlationId);
      if (existing?.runRef) {
        return { ok: true, ...existing };
      }
      // No SEOS mapping → E12 fail-closed (never invent an upstream lookup).
      return { ok: false, code: "not_found", pin: CEZAR_PIN, e12: true };
    },

    async getRun(runRef) {
      const res = await api(`/runs/${encodeURIComponent(runRef)}`);
      if (!res.ok) return { ok: false, code: "not_found", pin: CEZAR_PIN };
      return { ok: true, run: res.json, pin: CEZAR_PIN };
    },

    async sendMessage(runRef, _deliveryId, message) {
      const res = await api(`/runs/${encodeURIComponent(runRef)}/messages`, {
        method: "POST",
        body: { text: message?.text || message?.summary || String(message || "") },
      });
      if (!res.ok) return blocked("sendMessage", res.error || "http_error");
      return { ok: true, duplicate: false };
    },

    async resume(runRef) {
      const res = await api(`/runs/${encodeURIComponent(runRef)}/continue`, {
        method: "POST",
        body: {},
      });
      if (!res.ok) return blocked("resume", res.error || "http_error");
      return { ok: true, runRef, pin: CEZAR_PIN };
    },

    async cancel(runRef) {
      const res = await api(`/runs/${encodeURIComponent(runRef)}/cancel`, {
        method: "POST",
        body: {},
      });
      if (!res.ok) return blocked("cancel", res.error || "http_error");
      return { ok: true, pin: CEZAR_PIN };
    },

    async readEvents(runRef) {
      const run = await this.getRun(runRef);
      if (!run.ok) return run;
      return { ok: true, events: run.run?.events || [] };
    },

    async readUsage(runRef) {
      const run = await this.getRun(runRef);
      if (!run.ok) return run;
      const r = run.run || {};
      return {
        ok: true,
        usage: {
          inputTokens: r.inputTokens ?? null,
          outputTokens: r.outputTokens ?? null,
          tokensUsed: r.tokensUsed ?? null,
          costUsd: r.costUsd ?? null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          cacheConfidence: "unknown",
          process: r.usage || null,
          liveUsage: r.liveUsage || null,
        },
        pin: CEZAR_PIN,
      };
    },

    async getArtifacts(runRef) {
      const run = await this.getRun(runRef);
      if (!run.ok) return run;
      return { ok: true, artifacts: run.run?.artifacts || [] };
    },
  };
}

export { createFileCorrelationStore };
