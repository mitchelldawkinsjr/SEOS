import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCodexAdapter, resolveCodexModel, codexLimitHit } from "../src/index.mjs";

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

  it("a run stopped at its time limit is a timeout", async () => {
    const a = createCodexAdapter({
      live: true,
      registry: { routes: [{ routeId: "chatgpt-plus/gpt-6.2", modelId: "gpt-6.2", enabled: true }] },
      runner: async (_bin, args) => {
        if (args[0] !== "exec") return { stdout: "1.0.0\n" };
        throw Object.assign(new Error("stopped at the run time limit (40 min)"), { timedOut: true, stdout: "", stderr: "" });
      },
    });
    const r = await a.start({ prompt: "fix", label: "GPT-6.2", cwd: "/tmp/wt" }, "x_limit");
    assert.deepEqual([r.ok, r.code, r.message], [false, "timeout", "codex stopped at the run time limit (40 min)"]);
  });

  it("sets CODEX_HOME to ~/.codex, never $HOME (401 Missing bearer)", async () => {
    const { resolveCodexHome } = await import("../src/index.mjs");
    assert.equal(resolveCodexHome({ HOME: "/Users/x" }), "/Users/x/.codex");
    assert.equal(resolveCodexHome({ HOME: "/Users/x", CODEX_HOME: "/codex-home" }), "/codex-home");
    assert.notEqual(resolveCodexHome({ HOME: "/Users/x" }), "/Users/x");

    let seen;
    const prevHome = process.env.HOME;
    const prevCodex = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    process.env.HOME = "/Users/fake-home";
    try {
      const a = createCodexAdapter({
        live: true,
        registry: { routes: [{ routeId: "chatgpt-plus/gpt-6.2", modelId: "gpt-6.2", enabled: true }] },
        runner: async (_bin, _args, opts) => {
          seen = opts;
          return { stdout: '{"session_id":"s"}\n' };
        },
      });
      await a.start({ prompt: "hi", label: "GPT-6.2" }, "x-home");
      assert.equal(seen.env.CODEX_HOME, "/Users/fake-home/.codex");
      assert.notEqual(seen.env.CODEX_HOME, seen.env.HOME);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodex;
    }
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

describe("adapter-codex usage limit", () => {
  const registry = { routes: [{ routeId: "chatgpt-plus/gpt-6.2", modelId: "gpt-6.2", enabled: true }] };
  const launch = (runner, prompt = "review") =>
    createCodexAdapter({
      live: true,
      registry,
      runner: async (bin, args, opts) => (args[0] === "--version" ? { stdout: "codex 1.0" } : runner(bin, args, opts)),
    }).start({ prompt, label: "GPT-6.2", cwd: "/tmp/wt" }, "lim");

  it("maps a non-zero exit with a usage-limit error to rate_limited", async () => {
    const r = await launch(async () => {
      const e = new Error("Command failed: codex exec ... review");
      e.stdout = '{"type":"error","message":"You\'ve hit your usage limit. Try again at 9:14 PM."}\n';
      e.stderr = "";
      throw e;
    });
    assert.equal(r.code, "rate_limited");
    assert.match(r.message, /usage limit/);
  });

  it("maps a zero exit whose only outcome is a usage-limit error event to rate_limited", async () => {
    const r = await launch(async () => ({ stdout: '{"session_id":"s"}\n{"type":"turn.failed","error":{"message":"usage_limit_reached"}}\n' }));
    assert.equal(r.code, "rate_limited");
  });

  it("never matches the prompt or agent output", async () => {
    const r = await launch(async () => {
      const e = new Error("Command failed: codex exec ... fix the usage limit handler");
      e.stdout = '{"type":"agent_message","message":"added a usage limit check"}\n';
      e.stderr = "segfault";
      throw e;
    }, "fix the usage limit handler");
    assert.equal(r.code, "launch_failed");
    const ok = await launch(async () => ({ stdout: '{"session_id":"s"}\n{"type":"agent_message","message":"rate limit reached is handled"}\n' }));
    assert.equal(ok.ok, true);
    assert.equal(codexLimitHit("", ""), null);
  });

  it("keeps a completed turn even if Codex logged a retried limit error first", async () => {
    const r = await launch(async () => ({
      stdout: '{"session_id":"s"}\n{"type":"error","message":"429 rate limit reached, retrying"}\n{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}\n',
    }));
    assert.equal(r.ok, true);
  });
});

it("attests to a resumable review session only with a unique provider thread and completed turn", async () => {
  const topic = (id) => JSON.stringify({ type: "thread.started", thread_id: id });
  const done = JSON.stringify({ type: "turn.completed", usage: {} });
  for (const [events, verified] of [
    [[topic("t1"), done], true], [[topic("t1")], false],
    [[done], false], [[topic("t1"), topic("t2"), done], false],
  ]) {
    const a = createCodexAdapter({
      live: true,
      registry: { routes: [{ routeId: "chatgpt-plus/gpt-6.2", modelId: "gpt-6.2", enabled: true }] },
      runner: async (_bin, args) => ({ stdout: args[0] === "--version" ? "codex 1" : events.join("\n") }),
    });
    const r = await a.start({ prompt: "review", label: "GPT-6.2" }, "corr");
    assert.equal(r.reviewResumeVerified, verified);
  }
});
