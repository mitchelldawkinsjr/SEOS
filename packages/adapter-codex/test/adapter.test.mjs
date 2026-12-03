import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCodexAdapter, resolveCodexModel } from "../src/index.mjs";

describe("adapter-codex", () => {
  it("resolves GPT-6.2 Sol / Astra / Codex labels", () => {
    assert.equal(resolveCodexModel({ label: "GPT-6.2 Sol" }).modelId, "gpt-6.2-sol");
    assert.equal(resolveCodexModel({ label: "GPT-6.2 Astra" }).modelId, "gpt-6.2-astra");
    assert.equal(resolveCodexModel({ label: "GPT-6.2" }).modelId, "gpt-6.2-sol");
    assert.equal(resolveCodexModel({ label: "GPT-6.2 / Codex" }).modelId, "gpt-6.2-sol");
    assert.equal(resolveCodexModel({ label: "Codex" }).ok, true);
  });

  it("fails closed when codex binary missing", async () => {
    const a = createCodexAdapter({
      live: true,
      runner: async () => {
        throw new Error("ENOENT");
      },
      registry: {
        routes: [{ routeId: "chatgpt-plus/gpt-6.2", modelId: "gpt-6.2", enabled: true }],
      },
    });
    const start = await a.start({ prompt: "hi", label: "GPT-6.2" }, "x1");
    assert.equal(start.ok, false);
    assert.equal(start.code, "codex_not_installed");
  });
});

describe("adapter-codex worker launch", () => {
  it("runs in intent.cwd with workspace-write sandbox and launch timeout", async () => {
    let seen;
    const a = createCodexAdapter({
      live: true,
      registry: { routes: [{ routeId: "chatgpt-plus/gpt-6.2", modelId: "gpt-6.2", enabled: true }] },
      runner: async (_bin, args, opts) => {
        seen = { args, opts };
        return { stdout: '{"session_id":"s"}\n' };
      },
    });
    await a.start({ prompt: "fix", label: "GPT-6.2", cwd: "/tmp/wt", timeoutMs: 900_000 }, "x2");
    assert.equal(seen.opts.cwd, "/tmp/wt");
    assert.equal(seen.opts.timeout, 900_000);
    assert.deepEqual(seen.args.slice(seen.args.indexOf("-C"), seen.args.indexOf("-C") + 4), ["-C", "/tmp/wt", "-s", "workspace-write"]);
    assert.equal(seen.args.at(-1), "fix");
  });
});

it("extractCodexUsage sums turn.completed usage (real codex exec --json shape)", async () => {
  const { extractCodexUsage } = await import("../src/index.mjs");
  const lines = [
    '{"type":"thread.started","thread_id":"t1"}',
    "progress noise",
    '{"type":"turn.completed","usage":{"input_tokens":22751,"cached_input_tokens":13696,"cache_write_input_tokens":0,"output_tokens":5,"reasoning_output_tokens":0}}',
    '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":900,"cache_write_input_tokens":10,"output_tokens":20,"reasoning_output_tokens":7}}',
  ].join("\n");
  const u = extractCodexUsage(lines);
  assert.equal(u.inputTotal, 23751);
  assert.equal(u.cacheRead, 14596);
  assert.equal(u.uncachedInput, 9155);
  assert.equal(u.cacheWrite, 10);
  assert.equal(u.output, 25);
  assert.equal(u.reasoningSubset, 7);
  assert.equal(extractCodexUsage('{"type":"turn.started"}'), null);
});
