import { test } from "node:test";
import assert from "node:assert/strict";
import { formatStreamLine, toolFinished, createLogBatcher, createExecFileStreamingRunner, createOpenCodeStreamingRunner } from "../src/stream-runner.mjs";
import { spawnSync } from "node:child_process";
import { writeFileSync, chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("formatStreamLine summarizes opencode json", () => {
  assert.equal(
    formatStreamLine(JSON.stringify({ type: "step_finish", part: { type: "bash" } })),
    "step · done"
  );
  assert.equal(
    formatStreamLine(JSON.stringify({ type: "step_finish", part: { reason: "tool-calls", tokens: { output: 42 } } })),
    "step · calling tools · 42 tokens out"
  );
  assert.equal(formatStreamLine("plain log"), "plain log");
  assert.equal(formatStreamLine("  "), null);
});

test("formatStreamLine renders Claude stream-json messages", () => {
  const line = (o) => JSON.stringify(o);
  assert.equal(formatStreamLine(line({ type: "system", subtype: "init", model: "claude-sonnet-5-5" })), "session started · claude-sonnet-5-5");
  const assistant = line({
    type: "assistant",
    message: { content: [
      { type: "text", text: "Reading the rules." },
      { type: "tool_use", name: "Read", input: { file_path: "src/orders/orders-rules.mjs" } },
    ] },
  });
  assert.equal(formatStreamLine(assistant), "Reading the rules.\nRead · src/orders/orders-rules.mjs");
  const result = line({ type: "user", message: { content: [{ type: "tool_result", content: "line 1\nline 2" }] } });
  assert.equal(formatStreamLine(result), null, "summary hides successful tool output");
  assert.equal(formatStreamLine(result, { full: true }), "line 1\nline 2", "full view keeps it, line breaks included");
  const failed = line({ type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "ENOENT" }] } });
  assert.equal(formatStreamLine(failed), "error · ENOENT");
  const done = line({ type: "result", subtype: "success", result: "All checks pass.", usage: { output_tokens: 812 } });
  assert.equal(formatStreamLine(done), "done · 812 tokens out");
  assert.equal(formatStreamLine(done, { full: true }), "done · 812 tokens out\nAll checks pass.");
});

test("full view does not clip long text and shows Codex command output", () => {
  const long = "x".repeat(1500);
  const msg = JSON.stringify({ type: "text", part: { text: long } });
  assert.ok(formatStreamLine(msg).length <= 500);
  assert.equal(formatStreamLine(msg, { full: true }), long);
  const cmd = JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "npm test", aggregated_output: "# pass 5" } });
  assert.equal(formatStreamLine(cmd), "command_execution · npm test");
  assert.equal(formatStreamLine(cmd, { full: true }), "command_execution · npm test\n# pass 5");
});

test("createLogBatcher flushes on maxBatch and flush()", async () => {
  const seen = [];
  const batcher = createLogBatcher(
    async (events) => {
      seen.push(events.map((e) => e.text).join(","));
    },
    { intervalMs: 60_000, maxBatch: 2 }
  );
  batcher.push({ text: "a" });
  batcher.push({ text: "b" });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen, ["a,b"]);
  batcher.push({ text: "c" });
  await batcher.flush();
  assert.deepEqual(seen, ["a,b", "c"]);
});

test("createExecFileStreamingRunner surfaces JSON result on non-zero exit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-stream-"));
  const bin = join(dir, "fake-claude");
  writeFileSync(
    bin,
    `#!/bin/sh\nprintf '%s\\n' '{"result":"You'"'"'ve hit your 5-hour limit","usage":{"output_tokens":0}}'\nexit 1\n`
  );
  chmodSync(bin, 0o755);
  const lines = [];
  const runner = createExecFileStreamingRunner((ev) => lines.push(ev.text));
  await assert.rejects(
    () => runner(bin, [], { timeout: 5_000 }),
    (err) => {
      assert.match(String(err.message), /5-hour limit/);
      assert.equal(err.code, 1);
      assert.ok(err.stdout);
      return true;
    }
  );
  assert.ok(lines.some((t) => /5-hour limit/.test(t)));
  // smoke: spawnSync finds the script
  assert.equal(spawnSync(bin).status, 1);
});

test("with a change tracker, Claude edits leave their text out and finished tools are reported", async () => {
  const edit = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "src/a.ts", old_string: "one", new_string: "two" } }] } });
  assert.equal(formatStreamLine(edit, { full: true }), "Edit · src/a.ts\ntwo", "an untracked run still shows the new text");
  assert.equal(formatStreamLine(edit, { full: true, diffs: true }), "Edit · src/a.ts");
  const done = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } });
  const patch = JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: [{ path: "src/a.ts", kind: "update" }, { path: "src/b.ts", kind: "add" }], status: "completed" } });
  assert.equal(formatStreamLine(patch), "file_change · edited src/a.ts, added src/b.ts", "Codex file edits have a line of their own");
  assert.equal(formatStreamLine(patch.replace("item.completed", "item.started")), null);
  const dir = mkdtempSync(join(tmpdir(), "seos-stream-"));
  const bin = join(dir, "fake-agent");
  writeFileSync(bin, `#!/bin/sh\ncat <<'EOF'\n${[edit, done, patch, JSON.stringify({ type: "text", text: "done" })].join("\n")}\nEOF\n`);
  chmodSync(bin, 0o755);
  const order = [];
  await createExecFileStreamingRunner((ev) => order.push(ev.kind), { onToolDone: () => order.push("tool done") })(bin, []);
  assert.deepEqual(order, ["out", "out.full", "out.full", "tool done", "out", "out.full", "tool done", "out", "out.full"]);
});

test("toolFinished knows each agent's records", () => {
  const is = (o) => toolFinished(JSON.stringify(o));
  assert.equal(is({ type: "tool_use", part: { tool: "edit", state: { status: "completed" } } }), true);
  assert.equal(is({ type: "tool_use", part: { tool: "edit", state: { status: "running" } } }), false);
  assert.equal(is({ type: "item.completed", item: { type: "command_execution" } }), true);
  assert.equal(is({ type: "item.completed", item: { type: "agent_message" } }), false);
  assert.equal(is({ type: "user", message: { content: "hi" } }), false);
  assert.equal(toolFinished("plain text"), false);
});

test("an OpenCode run that ends on the used-up Go limit reaches the adapter as rate_limited", async () => {
  const { createOpenCodeAdapter } = await import("@seos/adapter-opencode");
  const dir = mkdtempSync(join(tmpdir(), "seos-oc-bin-"));
  try {
    const bin = join(dir, "opencode");
    writeFileSync(
      bin,
      `#!/bin/sh
case "$1" in
  models) echo opencode/big-pickle ;;
  run)
    echo '{"type":"step_start","part":{"type":"step-start"}}'
    echo '{"type":"error","error":{"type":"provider.quota","message":"Your OpenCode Go limit is used up. Use balance is on, but your balance is empty.","status":402}}'
    exit 1 ;;
  *) echo 2.3.0 ;;
esac
`,
      { mode: 0o755 }
    );
    const adapter = createOpenCodeAdapter({ live: true, bin, runner: createOpenCodeStreamingRunner(() => {}) });
    const r = await adapter.start({ prompt: "hi", model: "opencode/big-pickle" }, "c1");
    assert.deepEqual([r.ok, r.code], [false, "rate_limited"]);
    assert.match(r.message, /^Your OpenCode Go limit is used up/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run stopped at its time limit says so, however the CLI takes the stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-limit-"));
  // A transcript that mentions a limit: only the time ran out here.
  const talk = JSON.stringify({ type: "text", part: { text: "handle: You've hit your 5-hour limit, usage limit reached" } });
  const fake = (name, onTerm) => {
    const bin = join(dir, name);
    writeFileSync(bin, `#!/usr/bin/env node
process.on("SIGTERM", () => { ${onTerm} });
console.log(${JSON.stringify(talk)});
setInterval(() => {}, 1000);
`, { mode: 0o755 });
    return bin;
  };
  const exits1 = fake("exits1", "process.exit(1)"); // what OpenCode does: no exit signal
  const exits0 = fake("exits0", "process.exit(0)");
  const ignores = fake("ignores", "");
  // Gone at SIGTERM, but a process it started still holds its output open.
  const leaves = fake("leaves", 'require("node:child_process").spawn("sleep", ["30"], { stdio: "inherit", detached: true }).unref(); process.exit(1)');
  try {
    const opencode = createOpenCodeStreamingRunner(() => {}, { killGraceMs: 200 });
    const other = createExecFileStreamingRunner(() => {}, { killGraceMs: 200 });
    const { claudeLaunchFailure } = await import("@seos/adapter-claude");
    await Promise.all([exits1, exits0, ignores, leaves].map(async (bin) => {
      const started = Date.now();
      const r = await opencode({ bin, args: ["run"], timeoutMs: 1_000 });
      assert.deepEqual([r.ok, r.code, r.timedOut, r.error], [false, "timeout", true, "opencode stopped at the run time limit (1 s)"], bin);
      assert.match(r.stdout, /5-hour limit/, "what it printed is kept");
      const err = await other(bin, [], { timeout: 1_000 }).then(() => null, (e) => e);
      assert.equal(err?.timedOut, true, bin);
      assert.deepEqual(claudeLaunchFailure(err), { ok: false, code: "timeout", message: "claude stopped at the run time limit (1 s)" });
      assert.ok(Date.now() - started < 10_000, "it does not wait for what was left behind");
    }));
    // Stopped by someone else: not a time limit.
    const quick = fake("killed", "");
    writeFileSync(quick, "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
    const killed = await opencode({ bin: quick, args: ["run"], timeoutMs: 5_000 });
    assert.deepEqual([killed.timedOut, killed.code], [false, "launch_failed"]);
    assert.match(killed.error, /SIGTERM/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an OpenCode run that just stops reports how far it got, not its raw events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-stop-"));
  try {
    const bin = join(dir, "opencode");
    const events = [
      { type: "tool_use", part: { tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "fail 1" } } },
      { type: "step_finish", part: { reason: "tool-calls" } },
      { type: "step_start", part: {} },
    ].map((e) => JSON.stringify(e)).join("\n");
    writeFileSync(bin, `#!/usr/bin/env node
const a = process.argv[2];
if (a === "--version") console.log("1.0.0");
else if (a === "models") console.log("opencode/big-pickle");
else { console.log(${JSON.stringify(events)}); process.exitCode = 1; }
`, { mode: 0o755 });
    const { createOpenCodeAdapter } = await import("@seos/adapter-opencode");
    for (const runner of [createOpenCodeStreamingRunner(() => {}), undefined]) {
      const r = await createOpenCodeAdapter({ live: true, bin, runner }).start({ prompt: "hi", model: "opencode/big-pickle" }, "c1");
      assert.deepEqual([r.ok, r.code, r.message], [false, "launch_failed",
        "opencode exited 1 before the task was finished, after 1 step, without giving a reason; last tool call: bash · npm test"]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
