import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  admitModelId,
  loadCapabilityRegistry,
} from "@seos/economics";
import {
  FREE_HARNESS_MODELS,
  isBlockedPaidProviderModel,
  isOpenCodeGoOrFreeModel,
  listCatalogEntries,
  resolveModelForRole,
  resolveOpenCodeModel,
} from "./models.mjs";

export {
  FREE_HARNESS_MODELS,
  isBlockedPaidProviderModel,
  isOpenCodeGoOrFreeModel,
  listCatalogEntries,
  resolveModelForRole,
  resolveOpenCodeModel,
} from "./models.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_BIN = process.env.SEOS_OPENCODE_BIN || "opencode";
/** Free/no-charge OpenCode hosted model for harness probes only. */
const DEFAULT_PROBE_MODEL =
  process.env.SEOS_OPENCODE_PROBE_MODEL || "opencode/deepseek-v4.1-flash-free";

/**
 * Headless OpenCode adapter for portability when Cezar is unavailable.
 * OpenCode Go everyday models (GLM / DeepSeek) resolve via catalog; Bedrock stays fail-closed.
 */
export function createOpenCodeAdapter({
  bin = DEFAULT_BIN,
  probeModel = DEFAULT_PROBE_MODEL,
  live = process.env.SEOS_V2_OPENCODE_LIVE === "1",
  now = () => new Date().toISOString(),
  runner = defaultRunner,
  registry = null,
} = {}) {
  const capabilityRegistry = registry || loadCapabilityRegistry();
  const runs = new Map();
  const byCorrelation = new Map();

  const blocked = async (method, code = "unsupported") => ({
    ok: false,
    code,
    unsupported: true,
    message: `OpenCode ${method} blocked (live=${live}; set SEOS_V2_OPENCODE_LIVE=1 for OpenCode Go/free runs)`,
  });

  async function availableModels() {
    const probe = await probeOpenCode({ bin, runner });
    return probe.ok ? probe.models || [] : [];
  }

  return {
    name: "opencode",

    async capabilities() {
      const probe = await probeOpenCode({ bin, runner });
      const models = probe.models || [];
      const glm = resolveOpenCodeModel({ label: "GLM 5.3", availableModels: models });
      const deepseek = resolveOpenCodeModel({
        label: "DeepSeek Flash",
        availableModels: models,
      });
      return {
        idempotentStart: true,
        lookup: true,
        nativeDispatchInbox: false,
        messageAck: false,
        explicitModelAccount: probe.ok,
        sandbox: false,
        tokenBreakdown: probe.ok,
        quota: false,
        cancellation: false,
        context: {
          getSessionState: true,
          resumeWithDelta: Boolean(probe.ok),
          requestCompaction: "unknown",
          setWarmingPolicy: false,
        },
        warmingDefault: false,
        liveAuthorized: live,
        paidRoutesAuthorized: false,
        bedrockRoutesAuthorized: false,
        openCodeGo: {
          catalog: listCatalogEntries().map((e) => e.label),
          glm,
          deepseek,
          authHint:
            glm.source === "fallback_free" || deepseek.source === "fallback_free"
              ? "Run `opencode auth login` for OpenCode Go to unlock GLM 5.3 / DeepSeek Flash preferred IDs"
              : "OpenCode Go preferred models visible",
        },
        pinned: probe,
      };
    },

    async discoverProjects() {
      return [{ id: "proj_opencode_local", name: "OpenCode local" }];
    },

    async resolveModel({ role, label, model } = {}) {
      const models = await availableModels();
      let resolved;
      if (model) {
        if (isBlockedPaidProviderModel(model)) {
          return {
            ok: false,
            code: "paid_route_disabled",
            message: `Model ${model} requires Bedrock/paid authorization`,
          };
        }
        if (!isOpenCodeGoOrFreeModel(model) && !models.includes(model)) {
          return {
            ok: false,
            code: "model_not_allowlisted",
            message: `Model ${model} is not an OpenCode Go/free allowlisted id`,
          };
        }
        resolved = { ok: true, modelId: model, source: "explicit" };
      } else if (label) {
        resolved = resolveOpenCodeModel({ label, availableModels: models });
      } else if (role) {
        resolved = resolveModelForRole(role, models);
      } else {
        resolved = resolveOpenCodeModel({
          label: "DeepSeek Flash",
          availableModels: models,
        });
      }
      if (!resolved?.ok) return resolved;
      const admission = admitModelId(capabilityRegistry, resolved.modelId);
      if (!admission.ok) {
        return {
          ok: false,
          code: admission.code || "route_disabled",
          message: admission.message,
          routeId: admission.routeId,
        };
      }
      return { ...resolved, routeId: admission.routeId, admitted: true };
    },

    async start(intent, correlationId) {
      if (byCorrelation.has(correlationId)) {
        return byCorrelation.get(correlationId);
      }
      if (!live) {
        return blocked("start", "live_disabled");
      }

      const resolved = await this.resolveModel({
        role: intent?.role,
        label: intent?.label,
        model: intent?.model,
      });
      if (!resolved.ok) {
        return {
          ok: false,
          code: resolved.code || "model_resolve_failed",
          unsupported: true,
          message: resolved.message,
        };
      }
      const model = resolved.modelId || probeModel;
      if (isBlockedPaidProviderModel(model)) {
        return {
          ok: false,
          code: "paid_route_disabled",
          unsupported: true,
          message: `Model ${model} requires explicit paid/Bedrock authorization`,
        };
      }
      const admission = admitModelId(capabilityRegistry, model);
      if (!admission.ok) {
        return {
          ok: false,
          code: admission.code || "route_disabled",
          unsupported: true,
          message: admission.message,
          routeId: admission.routeId,
        };
      }

      // P4: reuse the recorded session id to continue it; otherwise a fresh one.
      const sessionId = intent?.resumeSessionRef
        ? String(intent.resumeSessionRef)
        : `ses_seos_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
      const prompt = intent?.prompt || "Reply with exactly: ok";
      const result = await runner({
        bin,
        args: [
          "run",
          "--standalone",
          "--archived",
          "--format",
          "json",
          "-s",
          sessionId,
          "-m",
          model,
          prompt,
        ],
        cwd: intent?.cwd || intent?.workdir || undefined,
        timeoutMs: Number(intent?.timeoutMs || process.env.SEOS_OPENCODE_TIMEOUT_MS || 600_000),
      });

      if (!result.ok && !(!result.timedOut && finishedDespiteRefusal(result.stdout))) {
        return {
          ok: false,
          code: !result.timedOut && OPENCODE_LIMIT.test(String(result.error || "")) ? "rate_limited" : result.code || (result.timedOut ? "timeout" : "launch_failed"),
          message: result.error,
          timedOut: Boolean(result.timedOut),
          launch_unknown: false,
        };
      }

      const usage = extractUsage(result.stdout);
      // -s is only a requested ID. The CLI must report that same session in its
      // JSON event stream before a format-only continuation can be trusted.
      const observedSessions = new Set();
      for (const line of String(result.stdout || "").split("\n")) {
        try {
          const event = JSON.parse(line);
          if (typeof event.sessionID === "string" && event.sessionID) observedSessions.add(event.sessionID);
        } catch { /* non-JSON progress */ }
      }
      const reviewResumeVerified = observedSessions.size === 1 && observedSessions.has(sessionId);
      const runRef = `run_${randomUUID()}`;
      const record = {
        runRef,
        sessionRef: sessionId,
        correlationId,
        state: "terminal",
        intent: { ...intent, model, modelResolve: resolved },
        events: [{ type: "completed", at: now() }],
        usage: usage ? [usage] : [],
        createdAt: now(),
        rawTail: result.stdout.split("\n").filter(Boolean).slice(-5),
      };
      runs.set(runRef, record);
      const out = {
        ok: true,
        runRef,
        sessionRef: sessionId,
        reviewResumeVerified,
        state: "terminal",
        model,
        modelResolve: resolved,
        usage,
      };
      byCorrelation.set(correlationId, out);
      return out;
    },

    async lookup(correlationId) {
      const hit = byCorrelation.get(correlationId);
      if (!hit) return { ok: false, code: "not_found" };
      return { ok: true, ...hit };
    },

    async getRun(runRef) {
      const run = runs.get(runRef);
      if (!run) return { ok: false, code: "not_found" };
      return { ok: true, run };
    },

    sendMessage: () => blocked("sendMessage"),
    resume: () => blocked("resume"),
    cancel: () => blocked("cancel"),

    async readEvents(runRef) {
      const run = runs.get(runRef);
      if (!run) return { ok: false, code: "not_found" };
      return { ok: true, events: run.events };
    },

    async readUsage(runRef) {
      const run = runs.get(runRef);
      if (!run) return { ok: false, code: "not_found" };
      return { ok: true, usage: run.usage };
    },

    getArtifacts: () => blocked("getArtifacts"),
  };
}

export async function probeOpenCode({ bin = DEFAULT_BIN, runner = defaultRunner } = {}) {
  try {
    const version = await runner({ bin, args: ["--version"] });
    if (!version.ok) {
      return { ok: false, binary: bin, error: version.error, verificationStatus: "failed" };
    }
    const models = await runner({ bin, args: ["models"] });
    const modelList = models.ok
      ? models.stdout
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
      : [];
    return {
      ok: true,
      binary: bin,
      version: version.stdout.trim(),
      modelCount: modelList.length,
      models: modelList,
      freeModels: modelList.filter((m) => m.includes("-free") || FREE_HARNESS_MODELS.includes(m)),
      verificationStatus: "probed",
      observedAt: new Date().toISOString(),
      source: "opencode-cli",
    };
  } catch (err) {
    return {
      ok: false,
      binary: bin,
      error: String(err?.message || err),
      verificationStatus: "failed",
    };
  }
}

function extractUsage(stdout = "") {
  // A run has one step_finish per model step; the run's usage is their sum.
  const sum = { uncached: 0, read: 0, write: 0, output: 0, reasoning: 0, cost: 0, steps: 0, costSeen: false };
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    const t = evt?.type === "step_finish" ? evt.part?.tokens : null;
    if (!t) continue;
    sum.steps += 1;
    sum.uncached += Number(t.input) || 0; // OpenCode reports input excluding cache reads
    sum.read += Number(t.cache?.read) || 0;
    sum.write += Number(t.cache?.write) || 0;
    sum.output += Number(t.output) || 0;
    sum.reasoning += Number(t.reasoning) || 0;
    if (evt.part.cost != null) {
      sum.cost += Number(evt.part.cost) || 0;
      sum.costSeen = true;
    }
  }
  if (!sum.steps) return null;
  return {
    source: "opencode",
    mode: "delta",
    steps: sum.steps,
    uncachedInput: sum.uncached,
    inputTotal: sum.uncached + sum.read + sum.write,
    cacheRead: sum.read,
    cacheWrite: sum.write,
    output: sum.output,
    reasoningSubset: sum.reasoning,
    // Provider-reported price of the tokens (API-equivalent); billing mode decides if it is cash.
    reportedCostMicros: sum.costSeen ? Math.round(sum.cost * 1e6) : null,
    provenance: "opencode-step_finish",
    confidence: "reported",
  };
}

const REFUSED_INPUT = /request for input this run cannot answer/i;

/**
 * OpenCode exits non-zero when it cancels a permission request no one can answer (web search in an
 * unattended run), even after the agent finished. True when the last step stopped normally and every
 * error event is such a refusal; the worker's verification gate still checks the work.
 */
export function finishedDespiteRefusal(stdout) {
  let finished = false;
  for (const line of String(stdout || "").split("\n")) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e?.type === "step_finish") finished = e.part?.reason === "stop";
    else if (e?.type === "error" && !REFUSED_INPUT.test(JSON.stringify(e))) return false;
  }
  return finished;
}

/** OpenCode Go allowance spent (weekly/5-hour/monthly cap, 429, no credits): park, don't retry. */
export const OPENCODE_LIMIT =
  /\b(weekly|monthly|daily|5-hour|rolling|usage|rate)[ -]limit\b|limit (reached|exceeded)|quota (exceeded|exhausted|reached)|insufficient (credits|balance|quota)|too many requests|\b429\b/i;

async function defaultRunner({ bin, args, timeoutMs = 120_000, cwd } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: process.env,
      cwd: cwd || undefined,
    });
    return { ok: true, stdout: String(stdout || ""), stderr: String(stderr || "") };
  } catch (err) {
    const timedOut = Boolean(err?.killed) || err?.signal === "SIGTERM";
    const stderr = String(err?.stderr || "").trim();
    // opencode --format json reports errors on stdout; err.message is just argv + prompt.
    const stdoutTail = String(err?.stdout || "").trim().slice(-1500);
    const base = timedOut
      ? `opencode timed out after ${timeoutMs}ms`
      : stderr ||
        stdoutTail ||
        `opencode exited ${err?.code ?? "?"}${err?.signal ? ` (${err.signal})` : ""} with no output`;
    return {
      ok: false,
      error: base.slice(0, 2000),
      timedOut,
      stdout: String(err?.stdout || ""),
      code: timedOut ? "timeout" : "launch_failed",
    };
  }
}
