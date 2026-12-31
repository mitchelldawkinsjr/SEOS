/**
 * Claude Pro adapter via Claude Code CLI (`claude -p`).
 * Subscription-funded (Sonnet/Opus 5.5) — not Bedrock metered.
 */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { admitModelId, loadCapabilityRegistry } from "@seos/economics";
import {
  CLAUDE_PRO_CATALOG,
  listClaudeCatalogEntries,
  resolveClaudeModel,
  isClaudeProLabel,
} from "./models.mjs";

export {
  CLAUDE_PRO_CATALOG,
  listClaudeCatalogEntries,
  resolveClaudeModel,
  isClaudeProLabel,
} from "./models.mjs";

const execFileAsync = promisify(execFile);
const DEFAULT_BIN = process.env.SEOS_CLAUDE_BIN || "claude";

/** Claude CLI often exits non-zero while still writing JSON with the real reason. */
/**
 * The final result object from `claude -p` stdout: a single JSON document
 * (`--output-format json`) or the last `type: "result"` line of NDJSON
 * (`--output-format stream-json`). Returns null when neither is present.
 */
export function parseClaudeOutput(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    /* NDJSON */
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const j = JSON.parse(lines[i]);
      if (j?.type === "result") return j;
    } catch {
      /* not a JSON line */
    }
  }
  return null;
}

export function claudeLaunchFailure(err, stdoutFallback = "") {
  // Before the transcript is read: an agent that wrote about a usage limit did not hit one.
  if (err?.timedOut) return { ok: false, code: "timeout", message: `claude ${err.message}` };
  const stdout = String(err?.stdout ?? stdoutFallback ?? "");
  const stderr = String(err?.stderr || "").trim();
  const j = parseClaudeOutput(stdout);
  const fromJson = j?.result || j?.error || j?.message || null;
  const message = String(fromJson || stderr || err?.message || err || "claude launch failed").slice(
    0,
    2000
  );
  const rateLimited =
    /you've hit your\b.{0,40}\blimit\b|5-hour limit|usage limit(?:\s+reached)?/i.test(message);
  // A lapsed login is not the stream's fault: the plane requeues the launch without counting it.
  const authRequired = !rateLimited && CLAUDE_AUTH_ERROR.test(message);
  return {
    ok: false,
    code: rateLimited ? "rate_limited" : authRequired ? "auth_required" : "launch_failed",
    message,
  };
}

/**
 * Claude Code's own wording when it has no usable login: "Not logged in · Please run /login",
 * "Invalid API key · Please run /login", an expired OAuth token, or a 401 authentication_error.
 */
export const CLAUDE_AUTH_ERROR =
  /\bnot logged in\b|please run \/login|invalid api key|oauth token (?:has )?expired|token has expired|authentication_error|\b401\b.{0,40}\b(?:unauthori[sz]ed|authentication)/i;

async function probeClaude({ bin = DEFAULT_BIN, runner = execFileAsync } = {}) {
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

export function createClaudeAdapter({
  bin = DEFAULT_BIN,
  live = process.env.SEOS_V2_CLAUDE_LIVE === "1",
  runner = execFileAsync,
  registry = null,
} = {}) {
  const capabilityRegistry = registry || loadCapabilityRegistry();
  const runs = new Map();
  const byCorrelation = new Map();

  return {
    name: "claude",
    funding: "Claude Pro",

    async capabilities() {
      const probe = await probeClaude({ bin, runner });
      return {
        idempotentStart: true,
        lookup: true,
        catalog: listClaudeCatalogEntries().map((e) => e.label),
        liveAuthorized: live && probe.ok,
        subscription: "Claude Pro",
        pinned: probe,
        paidRoutesAuthorized: false,
        bedrockRoutesAuthorized: false,
      };
    },

    async resolveModel({ label, model } = {}) {
      const resolved = resolveClaudeModel({ label, model });
      if (!resolved.ok) return resolved;
      const admission = admitModelId(capabilityRegistry, resolved.modelId);
      // Also try route by label-based routeId
      if (!admission.ok) {
        const byLabel = admitModelId(
          capabilityRegistry,
          resolved.label === "Opus 5.5" ? "claude-pro/opus-5.5" : "claude-pro/sonnet-5.5"
        );
        if (!byLabel.ok) return { ok: false, code: admission.code, message: admission.message };
        return { ...resolved, routeId: byLabel.routeId, admitted: true };
      }
      return { ...resolved, routeId: admission.routeId, admitted: true };
    },

    async start(intent, correlationId) {
      if (byCorrelation.has(correlationId)) return byCorrelation.get(correlationId);
      if (!live) {
        return {
          ok: false,
          code: "live_disabled",
          unsupported: true,
          message: "Set SEOS_V2_CLAUDE_LIVE=1 for Claude Pro runs",
        };
      }
      const resolved = await this.resolveModel({
        label: intent?.label || "Sonnet 5.5",
        model: intent?.model,
      });
      if (!resolved.ok) {
        return { ok: false, code: resolved.code, message: resolved.message, unsupported: true };
      }

      const prompt = intent?.prompt || "SEOS Claude Pro workstream: reply with exactly: ok";
      let raw;
      try {
        const cwd = intent?.cwd || intent?.workdir || undefined;
        // stream-json (needs --verbose) prints each message as it happens, so the worker can tee
        // a live transcript; the final `result` line carries the same fields as `json`.
        const args = ["-p", prompt, "--model", resolved.modelId, "--output-format", "stream-json", "--verbose"];
        // P4: continue the session that wrote this branch (same worktree path, so same project).
        if (intent?.resumeSessionRef) args.push("--resume", String(intent.resumeSessionRef));
        if (cwd) {
          // Worker launch in an isolated worktree: allow edits there plus bounded shell
          // (git/tests). Variadic --allowedTools must stay last so it can't eat the prompt.
          args.push(
            "--permission-mode",
            "acceptEdits",
            "--allowedTools",
            "Read",
            "Grep",
            "Glob",
            "Edit",
            "Write",
            "Bash(git:*)",
            "Bash(npm:*)",
            "Bash(npx:*)",
            "Bash(node:*)",
            "Bash(mkdir:*)",
            "Bash(ls:*)"
          );
        }
        const { stdout } = await runner(bin, args, {
          cwd,
          timeout: Number(intent?.timeoutMs || 180_000),
          maxBuffer: 8 * 1024 * 1024,
          env: process.env,
        });
        raw = parseClaudeOutput(stdout) || {};
      } catch (err) {
        return claudeLaunchFailure(err);
      }

      // Exit 0 can still carry a subscription limit string in `result` with no tokens.
      {
        const limitHit = claudeLaunchFailure(null, JSON.stringify(raw));
        if (limitHit.code === "rate_limited") return limitHit;
        // Only trust a login error on exit 0 when Claude flagged the result as an error;
        // an agent's own text can mention logging in.
        if (limitHit.code === "auth_required" && raw.is_error === true) return limitHit;
      }

      const runRef = String(raw.session_id || randomUUID());
      const usage = raw.usage
        ? {
            source: "claude",
            mode: "delta",
            uncachedInput: raw.usage.input_tokens || 0,
            inputTotal:
              (raw.usage.input_tokens || 0) +
              (raw.usage.cache_creation_input_tokens || 0) +
              (raw.usage.cache_read_input_tokens || 0),
            output: raw.usage.output_tokens || 0,
            cacheRead: raw.usage.cache_read_input_tokens || 0,
            cacheWrite: raw.usage.cache_creation_input_tokens || 0,
            reasoningSubset: null, // not reported separately by claude -p
            // API-equivalent price claude computes; on a Pro subscription this is not cash.
            reportedCostMicros: raw.total_cost_usd != null ? Math.round(raw.total_cost_usd * 1_000_000) : null,
            confidence: "reported",
            provenance: "claude-print-json",
          }
        : null;

      const out = {
        ok: true,
        runRef,
        sessionRef: runRef,
        // Never treat the generated fallback runRef as a resumable provider session.
        reviewResumeVerified: typeof raw.session_id === "string" && raw.session_id.length > 0 && raw.is_error !== true,
        correlationId,
        model: resolved.modelId,
        label: resolved.label,
        funding: "Claude Pro",
        result: raw.result || null,
        usage,
        harness: "claude",
      };
      runs.set(runRef, out);
      byCorrelation.set(correlationId, out);
      return out;
    },

    async lookup(correlationId) {
      const hit = byCorrelation.get(correlationId);
      return hit ? { ok: true, ...hit } : { ok: false, code: "not_found" };
    },

    async getRun(runRef) {
      const hit = runs.get(runRef);
      return hit ? { ok: true, run: hit } : { ok: false, code: "not_found" };
    },

    async cancel() {
      return { ok: false, code: "unsupported", message: "Claude print runs are one-shot" };
    },

    async readUsage(runRef) {
      const hit = runs.get(runRef);
      return hit?.usage
        ? { ok: true, usage: hit.usage }
        : { ok: false, code: "not_found" };
    },
  };
}

export { probeClaude };
