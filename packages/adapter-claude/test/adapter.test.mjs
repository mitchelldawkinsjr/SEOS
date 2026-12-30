import { describe, it, test } from "node:test";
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

  it("maps a lapsed Claude login to auth_required", () => {
    for (const text of [
      "Not logged in · Please run /login",
      "Invalid API key · Please run /login",
      'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}',
    ]) {
      const fail = claudeLaunchFailure({ message: "exited 1", stdout: JSON.stringify({ is_error: true, result: text }) });
      assert.equal(fail.code, "auth_required", text);
    }
    assert.equal(claudeLaunchFailure({ message: "spawn claude ENOENT" }).code, "launch_failed");
    // A usage cap stays a rate limit even if the text also mentions logging in.
    assert.equal(
      claudeLaunchFailure({ stdout: JSON.stringify({ result: "You've hit your 5-hour limit. Please run /login to switch" }) }).code,
      "rate_limited",
    );
  });

  it("reports auth_required on exit 0 only when Claude marks the result as an error", async () => {
    const make = (raw) =>
      createClaudeAdapter({
        live: true,
        registry: { routes: [{ routeId: "claude-pro/sonnet-5.5", modelId: "sonnet", enabled: true }] },
        runner: async (_bin, args) =>
          args[0] === "--version" ? { stdout: "2.0.0" } : { stdout: JSON.stringify(raw) },
      });
    const failed = await make({ is_error: true, result: "Not logged in · Please run /login" }).start(
      { prompt: "hi", label: "Sonnet 5.5", cwd: "/tmp" },
      "c-auth",
    );
    assert.equal(failed.code, "auth_required");
    const fine = await make({ is_error: false, result: "Added a note telling users to run /login first.", session_id: "s1" }).start(
      { prompt: "hi", label: "Sonnet 5.5", cwd: "/tmp" },
      "c-ok",
    );
    assert.notEqual(fine.code, "auth_required");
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

test("parseClaudeOutput reads the final result line of stream-json", async () => {
  const { parseClaudeOutput } = await import("../src/index.mjs");
  const ndjson = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } }),
    JSON.stringify({ type: "result", subtype: "success", session_id: "s1", result: "ok", usage: { output_tokens: 3 } }),
  ].join("\n");
  assert.equal(parseClaudeOutput(ndjson).result, "ok");
  assert.equal(parseClaudeOutput(JSON.stringify({ result: "single" })).result, "single", "plain json still works");
  assert.equal(parseClaudeOutput("not json"), null);
});

test("start passes stream-json and parses its result line", async () => {
  let seenArgs = null;
  const adapter = createClaudeAdapter({
    live: true,
    runner: async (_bin, args) => {
      seenArgs = args;
      return {
        stdout: [
          JSON.stringify({ type: "system", subtype: "init", session_id: "sess-9" }),
          JSON.stringify({ type: "result", subtype: "success", session_id: "sess-9", result: "done", usage: { input_tokens: 10, output_tokens: 4 } }),
        ].join("\n"),
      };
    },
  });
  const out = await adapter.start({ label: "Sonnet 5.5", prompt: "x" }, "corr-stream");
  assert.ok(seenArgs.includes("stream-json") && seenArgs.includes("--verbose"));
  assert.equal(out.ok, true);
  assert.equal(out.runRef, "sess-9");
  assert.equal(out.result, "done");
  assert.equal(out.usage.output, 4);
});

test("a fabricated Claude run ID is never evidence of resumable reviewer identity", async () => {
  for (const [raw, verified] of [
    [{ session_id: "sess", result: "done" }, true],
    [{ result: "done" }, false],
    [{ session_id: "sess", is_error: true, result: "failed" }, false],
  ]) {
    const a = createClaudeAdapter({ live: true, runner: async () => ({ stdout: JSON.stringify(raw) }) });
    const r = await a.start({ label: "Sonnet 5.5", prompt: "review" }, "corr");
    assert.equal(r.reviewResumeVerified, verified);
  }
});
