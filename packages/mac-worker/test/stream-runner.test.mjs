import { test } from "node:test";
import assert from "node:assert/strict";
import { formatStreamLine, createLogBatcher, createExecFileStreamingRunner } from "../src/stream-runner.mjs";
import { spawnSync } from "node:child_process";
import { writeFileSync, chmodSync, mkdtempSync } from "node:fs";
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
