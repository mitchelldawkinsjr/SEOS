/**
 * Spawn-based CLI runners that tee stdout/stderr lines to onLine.
 * OpenCode uses `{ bin, args, timeoutMs, cwd }`; Claude/Codex use execFile style.
 */
import { spawn } from "node:child_process";
import { openSync } from "node:fs";

/** Claude Code treats closed stdin (`ignore`) as a hang; open /dev/null instead. */
function stdinDevNull() {
  try {
    return openSync("/dev/null", "r");
  } catch {
    return "ignore";
  }
}

function enrichExitError(code, signal, timeoutMs, stdout, stderr) {
  const stderrTrim = String(stderr || "").trim();
  let fromJson = null;
  try {
    const j = JSON.parse(String(stdout || "{}"));
    fromJson = j?.result || j?.error || j?.message || null;
  } catch {
    /* ignore */
  }
  const detail =
    (fromJson && String(fromJson).slice(0, 1500)) ||
    stderrTrim.slice(0, 1500) ||
    String(stdout || "").trim().slice(-800);
  if (signal === "SIGTERM") {
    return detail ? `timed out after ${timeoutMs}ms: ${detail}` : `timed out after ${timeoutMs}ms`;
  }
  const base = `exited ${code ?? "?"}${signal ? ` (${signal})` : ""}`;
  return detail ? `${base}: ${detail}` : base;
}

function clip(value, max = 220) {
  const t = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!t) return "";
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function toolTarget(input) {
  if (!input || typeof input !== "object") return "";
  return (
    input.filePath ||
    input.file_path ||
    input.path ||
    input.file ||
    input.command ||
    input.pattern ||
    input.query ||
    input.url ||
    ""
  );
}

/** One attach line for an OpenCode `tool_use` (or Claude/Codex tool-shaped) event. */
function formatToolLine(j) {
  const part = j.part || j;
  const state = part.state || {};
  const input = state.input || j.input || {};
  const tool = part.tool || j.name || j.tool || "tool";
  const title = clip(state.title || input.description, 140);
  const where = clip(toolTarget(input), 160);
  const status = state.status && state.status !== "completed" ? state.status : "";
  const errRaw = state.error;
  const err = errRaw
    ? clip(typeof errRaw === "string" ? errRaw : errRaw.message || errRaw.data?.message, 180)
    : "";
  let line = title ? `${tool} · ${title}` : `${tool}${where ? ` · ${where}` : ""}`;
  if (title && where && !title.includes(where.slice(0, 40))) line += ` — ${where}`;
  if (status) line += ` (${status})`;
  if (err) line += ` — ${err}`;
  return clip(line, 500);
}

function formatStepFinish(j) {
  const part = j.part || {};
  const reason = part.reason === "tool-calls" ? "calling tools" : part.reason === "stop" ? "finished" : part.reason || "done";
  const out = Number(part.tokens?.output) || 0;
  return out ? `step · ${reason} · ${out} tokens out` : `step · ${reason}`;
}

/**
 * One human line from a CLI stdout record.
 * OpenCode `run --format json` is NDJSON (`text`, `tool_use`, `step_finish`, …).
 * Model-catalog probes and empty step markers are dropped.
 */
export function formatStreamLine(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (s[0] === "{") {
    try {
      const j = JSON.parse(s);
      const t = j.type || j.event || j.kind;
      if (t === "step_start" || t === "turn.started") return null;
      if (t === "step_finish") return formatStepFinish(j);
      if (t === "turn.completed") {
        const out = Number(j.usage?.output_tokens) || 0;
        return out ? `turn finished · ${out} tokens out` : "turn finished";
      }
      if (t === "thread.started") return "session started";
      if (t === "tool_use" || t === "tool_call" || t === "tool") return formatToolLine(j);
      if (t === "text" || t === "assistant") {
        return clip(j.part?.text || j.text || j.delta || j.message?.content, 500) || null;
      }
      if (t === "reasoning") {
        const text = clip(j.part?.text || j.text, 180);
        return text ? `thinking · ${text}` : null;
      }
      if (t === "error") {
        const err = j.error;
        const msg = clip(
          (err && (err.data?.message || err.message)) || j.message || err,
          400,
        );
        return msg ? `error · ${msg}` : "error";
      }
      if (t === "item.completed" || t === "item.started") {
        const item = j.item || {};
        const body = clip(item.text || item.command || item.aggregated_output, 300);
        const name = item.type || "item";
        return body ? `${name} · ${body}` : null;
      }
      if (j.result || j.message) return clip(j.result || j.message, 500);
      if (j.error) return `error · ${clip(typeof j.error === "string" ? j.error : j.error.message, 400)}`;
      return null;
    } catch {
      /* plain text */
    }
  }
  if (/^(opencode\/|opencode-go\/)\S+$/.test(s)) return null;
  if (/^opencode v\d/i.test(s)) return null;
  return s.slice(0, 500);
}

function attachLineReader(stream, onLine, kind) {
  if (!stream || typeof onLine !== "function") return;
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const text = formatStreamLine(line);
      if (text) onLine({ kind, text });
    }
  });
  stream.on("end", () => {
    const text = formatStreamLine(buf);
    if (text) onLine({ kind, text });
  });
}

/**
 * OpenCode adapter runner shape.
 * @param {(ev: { kind: string, text: string }) => void} onLine
 */
export function createOpenCodeStreamingRunner(onLine) {
  return async function streamingRunner({ bin, args, timeoutMs = 120_000, cwd } = {}) {
    return new Promise((resolve) => {
      const child = spawn(bin, args, {
        cwd: cwd || undefined,
        env: process.env,
        stdio: [stdinDevNull(), "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }, Math.max(1_000, Number(timeoutMs) || 120_000));

      child.stdout.on("data", (c) => {
        stdout += c;
      });
      child.stderr.on("data", (c) => {
        stderr += c;
      });
      // `opencode models` / `--version` share this runner. Only the session run belongs in Attach.
      if (args?.[0] === "run") {
        attachLineReader(child.stdout, onLine, "out");
        attachLineReader(child.stderr, onLine, "err");
      }

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ok: false,
          error: String(err?.message || err).slice(0, 2000),
          timedOut: false,
          stdout,
          code: "launch_failed",
        });
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const timedOut = signal === "SIGTERM" || signal === "SIGKILL";
        if (code === 0) {
          resolve({ ok: true, stdout, stderr });
          return;
        }
        const stdoutTail = stdout.trim().slice(-1500);
        const base = timedOut
          ? `opencode timed out after ${timeoutMs}ms`
          : stderr.trim() ||
            stdoutTail ||
            `opencode exited ${code ?? "?"}${signal ? ` (${signal})` : ""} with no output`;
        resolve({
          ok: false,
          error: base.slice(0, 2000),
          timedOut,
          stdout,
          code: timedOut ? "timeout" : "launch_failed",
        });
      });
    });
  };
}

/**
 * Claude / Codex execFile-compatible runner with line tee.
 * @param {(ev: { kind: string, text: string }) => void} onLine
 */
export function createExecFileStreamingRunner(onLine) {
  return function streamingExecFile(bin, args, opts = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        cwd: opts.cwd || undefined,
        env: opts.env || process.env,
        stdio: [stdinDevNull(), "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timeoutMs = Number(opts.timeout) || 180_000;
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }, Math.max(1_000, timeoutMs));

      child.stdout.on("data", (c) => {
        stdout += c;
      });
      child.stderr.on("data", (c) => {
        stderr += c;
      });
      attachLineReader(child.stdout, onLine, "out");
      attachLineReader(child.stderr, onLine, "err");

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve({ stdout, stderr });
          return;
        }
        const err = new Error(enrichExitError(code, signal, timeoutMs, stdout, stderr));
        err.code = code;
        err.killed = signal === "SIGTERM";
        err.signal = signal;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      });
    });
  };
}

/** Batch onLine callbacks into flush(events) every intervalMs or maxBatch lines. */
export function createLogBatcher(flush, { intervalMs = 800, maxBatch = 24 } = {}) {
  let buf = [];
  let timer = null;
  let inflight = Promise.resolve();

  function schedule() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      void drain();
    }, intervalMs);
  }

  async function drain() {
    if (!buf.length) return;
    const batch = buf;
    buf = [];
    inflight = inflight
      .then(() => flush(batch))
      .catch((err) => console.warn("stream flush:", err?.message || err));
    await inflight;
  }

  return {
    push(ev) {
      if (!ev?.text) return;
      buf.push(ev);
      if (buf.length >= maxBatch) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        void drain();
      } else {
        schedule();
      }
    },
    async flush() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await drain();
      await inflight;
    },
  };
}
