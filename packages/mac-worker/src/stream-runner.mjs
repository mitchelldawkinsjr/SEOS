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

// Full view: keep line breaks and length up to the plane's per-line cap.
const FULL_MAX = 2000;
function fullClip(value) {
  const t = String(value ?? "").trim();
  if (!t) return "";
  return t.length > FULL_MAX ? `${t.slice(0, FULL_MAX - 1)}…` : t;
}

function blockText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (typeof b === "string" ? b : b?.text || "")).filter(Boolean).join("\n");
}

/** Claude `--output-format stream-json`: assistant/user messages carry content blocks. */
function formatClaudeMessage(j, full, c) {
  const blocks = Array.isArray(j.message?.content) ? j.message.content : [];
  const lines = [];
  for (const b of blocks) {
    if (b?.type === "text") {
      const t = c(b.text, 500);
      if (t) lines.push(t);
    } else if (b?.type === "thinking") {
      const t = c(b.thinking, 180);
      if (t) lines.push(`thinking · ${t}`);
    } else if (b?.type === "tool_use") {
      const input = b.input || {};
      const what = c(input.description || toolTarget(input), 200);
      lines.push(`${b.name || "tool"}${what ? ` · ${what}` : ""}`);
      if (full && input.content) lines.push(c(input.content));
      if (full && input.new_string) lines.push(c(input.new_string));
    } else if (b?.type === "tool_result") {
      const out = blockText(b.content);
      if (b.is_error) lines.push(`error · ${c(out, 300)}`);
      else if (full && out.trim()) lines.push(c(out));
    }
  }
  return lines.length ? lines.join("\n") : null;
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
function formatToolLine(j, full = false, c = clip) {
  const part = j.part || j;
  const state = part.state || {};
  const input = state.input || j.input || {};
  const tool = part.tool || j.name || j.tool || "tool";
  const title = c(state.title || input.description, 140);
  const where = c(toolTarget(input), 160);
  const status = state.status && state.status !== "completed" ? state.status : "";
  const errRaw = state.error;
  const err = errRaw
    ? c(typeof errRaw === "string" ? errRaw : errRaw.message || errRaw.data?.message, 180)
    : "";
  let line = title ? `${tool} · ${title}` : `${tool}${where ? ` · ${where}` : ""}`;
  if (title && where && !title.includes(where.slice(0, 40))) line += ` — ${where}`;
  if (status) line += ` (${status})`;
  if (err) line += ` — ${err}`;
  if (full && state.output) line += `\n${c(state.output)}`;
  return c(line, 500);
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
 * Claude `--output-format stream-json` and Codex `exec --json` are handled too.
 * Model-catalog probes and empty step markers are dropped.
 * `full: true` keeps line breaks, tool output and long text (up to 2000 chars).
 */
export function formatStreamLine(raw, { full = false } = {}) {
  const c = full ? fullClip : clip;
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
      if (t === "system") return j.subtype === "init" ? `session started${j.model ? ` · ${j.model}` : ""}` : null;
      if ((t === "assistant" || t === "user") && Array.isArray(j.message?.content)) {
        return formatClaudeMessage(j, full, c);
      }
      if (t === "user") return null;
      if (t === "result" && (j.subtype || j.usage)) {
        const out = Number(j.usage?.output_tokens) || 0;
        const head = j.is_error ? "error" : "done";
        const tail = out ? ` · ${out} tokens out` : "";
        const body = j.is_error || full ? c(j.result, 500) : "";
        return `${head}${tail}${body ? `\n${body}` : ""}`;
      }
      if (t === "tool_use" || t === "tool_call" || t === "tool") return formatToolLine(j, full, c);
      if (t === "text" || t === "assistant") {
        return c(j.part?.text || j.text || j.delta || j.message?.content, 500) || null;
      }
      if (t === "reasoning") {
        const text = c(j.part?.text || j.text, 180);
        return text ? `thinking · ${text}` : null;
      }
      if (t === "error") {
        const err = j.error;
        const msg = c(
          (err && (err.data?.message || err.message)) || j.message || err,
          400,
        );
        return msg ? `error · ${msg}` : "error";
      }
      if (t === "item.completed" || t === "item.started") {
        const item = j.item || {};
        const body = c(item.text || item.command || item.aggregated_output, 300);
        const name = item.type || "item";
        if (!body) return null;
        const output = full && item.command && t === "item.completed" ? c(item.aggregated_output) : "";
        return `${name} · ${body}${output ? `\n${output}` : ""}`;
      }
      if (j.result || j.message) return c(j.result || j.message, 500);
      if (j.error) return `error · ${c(typeof j.error === "string" ? j.error : j.error.message, 400)}`;
      return null;
    } catch {
      /* plain text */
    }
  }
  if (/^(opencode\/|opencode-go\/)\S+$/.test(s)) return null;
  if (/^opencode v\d/i.test(s)) return null;
  return s.slice(0, full ? FULL_MAX : 500);
}

/** Emit the short summary line plus its full-view twin (`<kind>.full`) so the full view is complete. */
function emitLine(line, onLine, kind) {
  const text = formatStreamLine(line);
  if (text) onLine({ kind, text });
  const fullText = formatStreamLine(line, { full: true });
  if (fullText) onLine({ kind: `${kind}.full`, text: fullText });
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
      emitLine(line, onLine, kind);
    }
  });
  stream.on("end", () => emitLine(buf, onLine, kind));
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
