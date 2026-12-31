/**
 * ChatGPT Plus / Codex adapter.
 * Fail-closed until `codex` CLI is installed and SEOS_V2_CODEX_LIVE=1.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { admitModelId, loadCapabilityRegistry } from "@seos/economics";
import {
  CHATGPT_PLUS_CATALOG,
  listCodexCatalogEntries,
  resolveCodexModel,
  isChatGptPlusLabel,
} from "./models.mjs";

/** Codex CLI config dir (auth.json). Never fall back to $HOME — that yields 401 Missing bearer. */
export function resolveCodexHome(env = process.env) {
  if (env.CODEX_HOME) return env.CODEX_HOME;
  const home = env.HOME || homedir();
  return home ? join(home, ".codex") : undefined;
}

export {
  CHATGPT_PLUS_CATALOG,
  listCodexCatalogEntries,
  resolveCodexModel,
  isChatGptPlusLabel,
} from "./models.mjs";

const execFileAsync = promisify(execFile);
const DEFAULT_BIN = process.env.SEOS_CODEX_BIN || "codex";

async function probeCodex({ bin = DEFAULT_BIN, runner = execFileAsync } = {}) {
  try {
    const { stdout } = await runner(bin, ["--version"], {
      timeout: 15_000,
      env: process.env,
    });
    return { ok: true, version: String(stdout || "").trim() };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

export function createCodexAdapter({
  bin = DEFAULT_BIN,
  live = process.env.SEOS_V2_CODEX_LIVE === "1",
  runner = execFileAsync,
  registry = null,
} = {}) {
  const capabilityRegistry = registry || loadCapabilityRegistry();
  const byCorrelation = new Map();

  return {
    name: "codex",
    funding: "ChatGPT Plus",

    async capabilities() {
      const probe = await probeCodex({ bin, runner });
      return {
        idempotentStart: true,
        lookup: true,
        catalog: listCodexCatalogEntries().map((e) => e.label),
        liveAuthorized: live && probe.ok,
        subscription: "ChatGPT Plus",
        pinned: probe,
        installed: probe.ok,
        paidRoutesAuthorized: false,
        bedrockRoutesAuthorized: false,
      };
    },

    async resolveModel({ label, model } = {}) {
      const resolved = resolveCodexModel({
        label: label || "GPT-6.2 Sol",
        model,
      });
      if (!resolved.ok) return resolved;
      const routeCandidates = [
        resolved.modelId === "gpt-6.2-astra"
          ? "chatgpt-plus/gpt-6.2-astra"
          : "chatgpt-plus/gpt-6.2-sol",
        "chatgpt-plus/gpt-6.2",
        "chatgpt-plus/codex",
        resolved.modelId,
      ];
      const admission =
        routeCandidates.map((id) => admitModelId(capabilityRegistry, id)).find((a) => a.ok) ||
        admitModelId(capabilityRegistry, resolved.modelId);
      if (!admission.ok) {
        return { ok: false, code: admission.code, message: admission.message };
      }
      return { ...resolved, routeId: admission.routeId, admitted: true };
    },

    async start(intent, correlationId) {
      if (byCorrelation.has(correlationId)) return byCorrelation.get(correlationId);
      const probe = await probeCodex({ bin, runner });
      if (!probe.ok) {
        return {
          ok: false,
          code: "codex_not_installed",
          unsupported: true,
          message:
            "ChatGPT Plus / Codex CLI not found — install `codex` and set SEOS_V2_CODEX_LIVE=1",
        };
      }
      if (!live) {
        return {
          ok: false,
          code: "live_disabled",
          unsupported: true,
          message: "Set SEOS_V2_CODEX_LIVE=1 for ChatGPT Plus / Codex runs",
        };
      }
      const resolved = await this.resolveModel({
        label: intent?.label || "GPT-6.2 Sol",
        model: intent?.model,
      });
      if (!resolved.ok) {
        return { ok: false, code: resolved.code, message: resolved.message, unsupported: true };
      }

      const prompt = intent?.prompt || "SEOS ChatGPT Plus workstream: reply with exactly: ok";
      try {
        const cwd = intent?.cwd || intent?.workdir || undefined;
        const { stdout } = await runner(
          bin,
          [
            "exec",
            "--skip-git-repo-check",
            "--json",
            // Worker launch: work inside the isolated worktree, writes limited to it.
            ...(cwd ? ["-C", cwd, "-s", "workspace-write"] : []),
            "-m",
            resolved.modelId,
            // P4: `codex exec resume <id> <prompt>` continues a recorded session.
            // shortcut: flag order not yet checked against a live codex CLI; a refusal falls back to a cold start.
            ...(intent?.resumeSessionRef ? ["resume", String(intent.resumeSessionRef)] : []),
            prompt,
          ],
          {
            cwd,
            timeout: Number(intent?.timeoutMs || 180_000),
            maxBuffer: 8 * 1024 * 1024,
            env: (() => {
              const codexHome = resolveCodexHome(process.env);
              return codexHome
                ? { ...process.env, CODEX_HOME: codexHome }
                : { ...process.env };
            })(),
          }
        );
        const text = String(stdout || "");
        let sessionId = null;
        const threadIds = new Set();
        let completedTurn = false;
        for (const line of text.split("\n")) {
          try {
            const ev = JSON.parse(line);
            if (ev?.session_id) sessionId = ev.session_id;
            if (ev?.thread_id) sessionId = sessionId || ev.thread_id;
            if (ev?.type === "thread.started" && typeof ev.thread_id === "string" && ev.thread_id) threadIds.add(ev.thread_id);
            if (ev?.type === "turn.completed") completedTurn = true;
          } catch {
            /* non-json progress line */
          }
        }
        const limitHit = codexLimitHit(text);
        if (limitHit) return limitHit;
        const usage = extractCodexUsage(text);
        const out = {
          ok: true,
          runRef: sessionId || `codex_${correlationId}`,
          sessionRef: sessionId,
          reviewResumeVerified: completedTurn && threadIds.size === 1 && threadIds.has(sessionId),
          correlationId,
          model: resolved.modelId,
          label: resolved.label,
          funding: "ChatGPT Plus",
          result: text.slice(0, 4000),
          usage,
          harness: "codex",
        };
        byCorrelation.set(correlationId, out);
        return out;
      } catch (err) {
        return (
          codexLimitHit(err?.stdout, err?.stderr) || {
            ok: false,
            code: err?.timedOut ? "timeout" : "launch_failed",
            message: err?.timedOut ? `codex ${err.message}` : String(err?.message || err),
          }
        );
      }
    },

    async lookup(correlationId) {
      const hit = byCorrelation.get(correlationId);
      return hit ? { ok: true, ...hit } : { ok: false, code: "not_found" };
    },

    async cancel() {
      return { ok: false, code: "unsupported" };
    },
  };
}

const CODEX_LIMIT = /usage[ _]limit|you've hit your\b.{0,40}\blimit\b|rate[ _]limit[ _]reached|insufficient_quota/i;

/**
 * ChatGPT Plus usage limit → `rate_limited`, so the plane parks the stream for quota instead of
 * relaunching it. Reads only stderr and JSON error/fail events, never agent messages or the failed
 * command line (which carries the prompt). A run that completed its turn is never a limit hit, even if
 * Codex logged a retried 429 on the way.
 */
export function codexLimitHit(stdout = "", stderr = "") {
  const errors = [String(stderr || "")];
  for (const line of String(stdout || "").split("\n")) {
    try {
      const ev = JSON.parse(line);
      if (ev?.type === "turn.completed") return null;
      if (/error|fail/i.test(String(ev?.type || ev?.msg?.type || ""))) errors.push(JSON.stringify(ev));
    } catch {
      /* non-json progress line */
    }
  }
  const message = errors.find((e) => CODEX_LIMIT.test(e));
  return message ? { ok: false, code: "rate_limited", message: message.trim().slice(0, 2000) } : null;
}

/**
 * Token usage from `codex exec --json`: one `turn.completed` event per turn,
 * summed. Codex's input_tokens already includes cached_input_tokens.
 */
export function extractCodexUsage(text) {
  let found = false;
  const u = { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  for (const line of String(text || "").split("\n")) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev?.type !== "turn.completed" || !ev.usage) continue;
    found = true;
    u.input += ev.usage.input_tokens || 0;
    u.cached += ev.usage.cached_input_tokens || 0;
    u.cacheWrite += ev.usage.cache_write_input_tokens || 0;
    u.output += ev.usage.output_tokens || 0;
    u.reasoning += ev.usage.reasoning_output_tokens || 0;
  }
  if (!found) return null;
  return {
    source: "codex",
    mode: "delta",
    uncachedInput: Math.max(0, u.input - u.cached),
    inputTotal: u.input,
    output: u.output,
    cacheRead: u.cached,
    cacheWrite: u.cacheWrite,
    reasoningSubset: u.reasoning,
    reportedCostMicros: null, // codex exec reports no price; ChatGPT Plus is a subscription
    confidence: "reported",
    provenance: "codex-exec-json",
  };
}

export { probeCodex };
