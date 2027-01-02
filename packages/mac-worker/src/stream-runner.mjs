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

const KILL_GRACE_MS = 10_000;

/**
 * Stop a run at its time limit. `hit` is ours to know: a CLI that handles SIGTERM exits with a code
 * of its own (OpenCode does), so the exit signal says nothing about why it stopped. A CLI that ignores
 * SIGTERM is killed, and its pipes closed, or a process it left behind would keep the run open.
 */
function runLimit(child, timeoutMs, graceMs) {
  const limit = { hit: false, clear: () => clearTimeout(timer) };
  let timer = setTimeout(() => {
    limit.hit = true;
    child.kill("SIGTERM");
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
    }, graceMs);
  }, Math.max(1_000, timeoutMs));
  return limit;
}

function limitMessage(timeoutMs) {
  const s = Math.round(timeoutMs / 1000);
  return `stopped at the run time limit (${s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`})`;
}

function enrichExitError(code, signal, stdout, stderr) {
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
function formatClaudeMessage(j, full, c, diffs) {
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
      // With a change tracker the edit follows as a diff, so its text isn't sent twice.
      if (full && !diffs && input.content) lines.push(c(input.content));
      if (full && !diffs && input.new_string) lines.push(c(input.new_string));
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

const CHANGE_VERB = { add: "added", delete: "deleted", update: "edited" };

/** Codex names the files of a patch and what happened to each, without the text. */
function formatFileChange(item, c) {
  const files = (Array.isArray(item.changes) ? item.changes : []).map((f) => `${CHANGE_VERB[f?.kind] || "changed"} ${f?.path || "a file"}`);
  const failed = item.status === "failed" ? " (failed)" : "";
  return files.length ? c(`file_change · ${files.join(", ")}${failed}`, 500) : null;
}

/** True for a stdout record that says a tool call ended, which is when files may have changed. */
export function toolFinished(raw) {
  const s = String(raw || "").trim();
  if (s[0] !== "{") return false;
  try {
    const j = JSON.parse(s);
    const t = j.type || j.event || j.kind;
    if (t === "user") return Array.isArray(j.message?.content) && j.message.content.some((b) => b?.type === "tool_result");
    if (t === "tool_use") return !["pending", "running"].includes(j.part?.state?.status);
    return t === "item.completed" && ["command_execution", "file_change", "mcp_tool_call"].includes(j.item?.type);
  } catch {
    return false;
  }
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
 * `diffs: true` leaves out the text of Claude edits, because a change tracker sends them as diffs.
 */
export function formatStreamLine(raw, { full = false, diffs = false } = {}) {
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
        return formatClaudeMessage(j, full, c, diffs);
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
        if (item.type === "file_change") return t === "item.completed" ? formatFileChange(item, c) : null;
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
function emitLine(line, onLine, kind, onToolDone) {
  const diffs = Boolean(onToolDone);
  const text = formatStreamLine(line, { diffs });
  if (text) onLine({ kind, text });
  const fullText = formatStreamLine(line, { full: true, diffs });
  if (fullText) onLine({ kind: `${kind}.full`, text: fullText });
  if (onToolDone && toolFinished(line)) onToolDone();
}

function attachLineReader(stream, onLine, kind, onToolDone) {
  if (!stream || typeof onLine !== "function") return;
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      emitLine(line, onLine, kind, onToolDone);
    }
  });
  stream.on("end", () => emitLine(buf, onLine, kind, onToolDone));
}

/**
 * OpenCode adapter runner shape.
 * @param {(ev: { kind: string, text: string }) => void} onLine
 * @param {{ onToolDone?: () => void, killGraceMs?: number }} [hooks] called after each finished tool call
 */
export function createOpenCodeStreamingRunner(onLine, { onToolDone, killGraceMs = KILL_GRACE_MS } = {}) {
  return async function streamingRunner({ bin, args, timeoutMs: ms, cwd } = {}) {
    const timeoutMs = Number(ms) || 120_000;
    return new Promise((resolve) => {
      const child = spawn(bin, args, {
        cwd: cwd || undefined,
        env: process.env,
        stdio: [stdinDevNull(), "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const limit = runLimit(child, timeoutMs, killGraceMs);

      child.stdout.on("data", (c) => {
        stdout += c;
      });
      child.stderr.on("data", (c) => {
        stderr += c;
      });
      // `opencode models` / `--version` share this runner. Only the session run belongs in Attach.
      if (args?.[0] === "run") {
        attachLineReader(child.stdout, onLine, "out", onToolDone);
        attachLineReader(child.stderr, onLine, "err");
      }

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        limit.clear();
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
        limit.clear();
        const timedOut = limit.hit;
        if (code === 0 && !timedOut) {
          resolve({ ok: true, stdout, stderr });
          return;
        }
        const stdoutTail = stdout.trim().slice(-1500);
        const exit = `exited ${code ?? "?"}${signal ? ` (${signal})` : ""}`;
        const base = timedOut
          ? `opencode ${limitMessage(timeoutMs)}`
          : stderr.trim() ||
            stdoutTail ||
            `opencode ${exit} with no output`;
        resolve({
          ok: false,
          error: base.slice(0, 2000),
          timedOut,
          stdout,
          stderr,
          exit,
          code: timedOut ? "timeout" : "launch_failed",
        });
      });
    });
  };
}

/**
 * Claude / Codex execFile-compatible runner with line tee.
 * @param {(ev: { kind: string, text: string }) => void} onLine
 * @param {{ onToolDone?: () => void, killGraceMs?: number }} [hooks] called after each finished tool call
 */
export function createExecFileStreamingRunner(onLine, { onToolDone, killGraceMs = KILL_GRACE_MS } = {}) {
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
      const limit = runLimit(child, timeoutMs, killGraceMs);

      child.stdout.on("data", (c) => {
        stdout += c;
      });
      child.stderr.on("data", (c) => {
        stderr += c;
      });
      attachLineReader(child.stdout, onLine, "out", onToolDone);
      attachLineReader(child.stderr, onLine, "err");

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        limit.clear();
        reject(err);
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        limit.clear();
        if (code === 0 && !limit.hit) {
          resolve({ stdout, stderr });
          return;
        }
        const err = new Error(limit.hit ? limitMessage(timeoutMs) : enrichExitError(code, signal, stdout, stderr));
        err.code = code;
        err.timedOut = limit.hit;
        err.killed = limit.hit || signal === "SIGTERM";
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
