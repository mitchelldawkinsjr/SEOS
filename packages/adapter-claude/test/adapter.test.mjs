import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createClaudeAdapter, resolveClaudeModel, claudeLaunchFailure } from "../src/index.mjs";

describe("adapter-claude", () => {
  it("resolves Sonnet / Opus labels", () => {
    assert.equal(resolveClaudeModel({ label: "Sonnet 5.5" }).modelId, "sonnet");
    assert.equal(resolveClaudeModel({ label: "Opus 5.5" }).modelId, "opus");
  });

  it("maps Claude JSON exit payloads to rate_limited", () => {
    const err = {
      message: "exited 1",
      stdout: JSON.stringify({
        result: "You've hit your 5-hour limit · resets 12:50am (America/Detroit)",
        usage: { output_tokens: 0 },
      }),
    };
    const fail = claudeLaunchFailure(err);
    assert.equal(fail.code, "rate_limited");
    assert.match(fail.message, /5-hour limit/);
  });

  it("fails closed when live disabled", async () => {
    const a = createClaudeAdapter({ live: false });
    const start = await a.start({ prompt: "hi", label: "Sonnet 5.5" }, "c1");
    assert.equal(start.ok, false);
    assert.equal(start.code, "live_disabled");
  });

  it("posts through claude -p when live", async () => {
    const a = createClaudeAdapter({
      live: true,
      registry: {
        routes: [
          {
            routeId: "claude-pro/sonnet-5.5",
            modelId: "sonnet",
            enabled: true,
          },
        ],
      },
      runner: async (_bin, args) => {
        assert.ok(args.includes("-p"));
        assert.ok(args.includes("sonnet"));
        return {
          stdout: JSON.stringify({
            session_id: "ses_test",
            result: "ok",
            total_cost_usd: 0.01,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        };
      },
    });
    const start = await a.start({ prompt: "hi", label: "Sonnet 5.5" }, "c2");
    assert.equal(start.ok, true);
    assert.equal(start.runRef, "ses_test");
    assert.equal(start.funding, "Claude Pro");
  });
});

describe("adapter-claude worker launch", () => {
  it("runs in intent.cwd with the launch timeout and bounded tools", async () => {
    let seen;
    const a = createClaudeAdapter({
      live: true,
      registry: { routes: [{ routeId: "claude-pro/sonnet-5.5", modelId: "sonnet", enabled: true }] },
      runner: async (_bin, args, opts) => {
        seen = { args, opts };
        return { stdout: JSON.stringify({ session_id: "s", result: "ok", usage: {} }) };
      },
    });
    await a.start({ prompt: "review", label: "Sonnet 5.5", cwd: "/tmp/wt", timeoutMs: 1_200_000 }, "c3");
    assert.equal(seen.opts.cwd, "/tmp/wt");
    assert.equal(seen.opts.timeout, 1_200_000);
    assert.equal(seen.args[1], "review");
    assert.ok(seen.args.includes("acceptEdits"));
    assert.equal(seen.args.at(-1), "Bash(ls:*)");
  });
});
