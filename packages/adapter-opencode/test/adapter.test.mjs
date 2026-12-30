import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createOpenCodeAdapter, probeOpenCode } from "../src/index.mjs";

describe("adapter-opencode", () => {
  it("capabilities report probe and paid routes off", async () => {
    const adapter = createOpenCodeAdapter({
      live: false,
      runner: async ({ args }) => {
        if (args.includes("--version")) return { ok: true, stdout: "opencode v2.3.0\n" };
        if (args[0] === "models") {
          return { ok: true, stdout: "opencode/big-pickle\nopencode/flint-40b-free\n" };
        }
        return { ok: false, error: "unexpected" };
      },
    });
    const caps = await adapter.capabilities();
    assert.equal(caps.paidRoutesAuthorized, false);
    assert.equal(caps.bedrockRoutesAuthorized, false);
    assert.equal(caps.pinned.version, "opencode v2.3.0");
    assert.equal(caps.pinned.modelCount, 2);
  });

  it("start fails closed when live disabled", async () => {
    const adapter = createOpenCodeAdapter({ live: false });
    const res = await adapter.start({ prompt: "hi" }, "corr_1");
    assert.equal(res.ok, false);
    assert.equal(res.code, "live_disabled");
  });

  it("start rejects bedrock/paid model ids even when live", async () => {
    const adapter = createOpenCodeAdapter({
      live: true,
      runner: async ({ args }) => {
        if (args.includes("--version")) return { ok: true, stdout: "opencode v2.3.0\n" };
        if (args[0] === "models") return { ok: true, stdout: "opencode/big-pickle\n" };
        return { ok: false, error: "should not run" };
      },
    });
    const res = await adapter.start(
      { model: "us.amazon.ergo-1.0", prompt: "hi" },
      "corr_paid"
    );
    assert.equal(res.ok, false);
    assert.ok(
      ["paid_route_disabled", "model_not_allowlisted", "route_disabled", "route_unknown"].includes(
        res.code
      )
    );
  });

  it("start denies models not admitted by capability-registry", async () => {
    const adapter = createOpenCodeAdapter({
      live: true,
      registry: {
        routes: [
          {
            routeId: "opencode/big-pickle",
            modelId: "opencode/big-pickle",
            enabled: true,
            paid: false,
          },
        ],
      },
      runner: async ({ args }) => {
        if (args.includes("--version")) return { ok: true, stdout: "opencode v2.3.0\n" };
        if (args[0] === "models") {
          return { ok: true, stdout: "opencode/big-pickle\nopencode/flint-40b-free\n" };
        }
        return { ok: false, error: "should not run" };
      },
    });
    const denied = await adapter.start(
      { model: "opencode/flint-40b-free", prompt: "hi" },
      "corr_reg"
    );
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "route_unknown");
  });

  it("resolves DeepSeek Flash to free fallback when Go id missing", async () => {
    const adapter = createOpenCodeAdapter({
      live: false,
      runner: async ({ args }) => {
        if (args.includes("--version")) return { ok: true, stdout: "opencode v2.3.0\n" };
        if (args[0] === "models") {
          return { ok: true, stdout: "opencode/deepseek-v4.1-flash-free\n" };
        }
        return { ok: false, error: "unexpected" };
      },
    });
    const resolved = await adapter.resolveModel({ label: "DeepSeek Flash" });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.modelId, "opencode/deepseek-v4.1-flash-free");
  });

  it("start records usage from free model JSON events", async () => {
    const adapter = createOpenCodeAdapter({
      live: true,
      runner: async () => ({
        ok: true,
        stdout: [
          JSON.stringify({ type: "text", part: { text: "ok" } }),
          JSON.stringify({
            type: "step_finish",
            part: {
              cost: 0,
              tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 2, write: 0 } },
            },
          }),
        ].join("\n"),
      }),
    });
    const res = await adapter.start({ prompt: "hi", model: "opencode/big-pickle" }, "corr_ok");
    assert.equal(res.ok, true);
    assert.equal(res.state, "terminal");
    assert.equal(res.usage.cacheRead, 2);
    assert.equal(res.usage.uncachedInput, 10);
    assert.equal(res.usage.inputTotal, 12);
  });

  it("a finished run is not failed by a refused permission request; other errors still fail", async () => {
    const finish = JSON.stringify({ type: "step_finish", part: { reason: "stop", tokens: { input: 1, output: 1 } } });
    const refused = JSON.stringify({ type: "error", error: { name: "UnknownError", data: { message: "Cancelled a request for input this run cannot answer: Web Search" } } });
    const other = JSON.stringify({ type: "error", error: { data: { message: "provider exploded" } } });
    const midway = JSON.stringify({ type: "step_finish", part: { reason: "tool-calls", tokens: { input: 1, output: 1 } } });
    const run = (stdout, timedOut = false) =>
      createOpenCodeAdapter({ live: true, runner: async () => ({ ok: false, code: "launch_failed", error: "exit 1", timedOut, stdout }) })
        .start({ prompt: "hi", model: "opencode/big-pickle" }, `c_${Math.random()}`);
    assert.equal((await run([finish, refused].join("\n"))).ok, true);
    assert.equal((await run([finish, refused, other].join("\n"))).ok, false, "another error still fails");
    assert.equal((await run([midway, refused].join("\n"))).ok, false, "stopped mid-task still fails");
    assert.equal((await run([finish, refused].join("\n"), true)).ok, false, "a timeout still fails");
  });

  it("sums usage across every step of a run", async () => {
    const step = (input, read, output, cost) =>
      JSON.stringify({ type: "step_finish", part: { cost, tokens: { input, output, reasoning: 1, cache: { read, write: 5 } } } });
    const adapter = createOpenCodeAdapter({
      live: true,
      runner: async ({ args }) =>
        args[0] === "run"
          ? { ok: true, stdout: [step(100, 1000, 10, 0.01), "not json", step(50, 2000, 20, 0.02)].join("\n") }
          : { ok: true, stdout: args[0] === "models" ? "opencode/big-pickle\n" : "1.0.0\n" },
    });
    const res = await adapter.start({ prompt: "hi", model: "opencode/big-pickle" }, "corr_sum");
    assert.deepEqual(
      [res.usage.steps, res.usage.uncachedInput, res.usage.cacheRead, res.usage.cacheWrite, res.usage.output, res.usage.reasoningSubset, res.usage.inputTotal, res.usage.reportedCostMicros],
      [2, 150, 3000, 10, 30, 2, 3160, 30000]
    );
  });

  it("a spent OpenCode Go allowance is rate_limited (parked), other failures are not", async () => {
    const run = (error) =>
      createOpenCodeAdapter({
        live: true,
        runner: async ({ args }) =>
          args[0] === "run" ? { ok: false, error, code: "launch_failed" } : { ok: true, stdout: args[0] === "models" ? "opencode/big-pickle\n" : "1.0.0\n" },
      }).start({ prompt: "hi", model: "opencode/big-pickle" }, `corr_${error.length}`);
    for (const msg of ["You have reached your weekly limit for OpenCode Go", "Error: 429 Too Many Requests", "usage limit reached, resets Monday", "insufficient credits"]) {
      assert.equal((await run(msg)).code, "rate_limited", msg);
    }
    assert.equal((await run("SyntaxError in tool call")).code, "launch_failed");
  });

  it("probeOpenCode surfaces binary failure", async () => {
    const probe = await probeOpenCode({
      runner: async () => ({ ok: false, error: "missing" }),
    });
    assert.equal(probe.ok, false);
    assert.equal(probe.verificationStatus, "failed");
  });
});

it("attests to a resumable review session only when provider events confirm the requested ID", async () => {
  for (const outcome of ["matching", "missing", "different", "conflicting"]) {
    const a = createOpenCodeAdapter({
      live: true,
      runner: async ({ args }) => {
        if (args[0] !== "run") return { ok: true, stdout: args[0] === "models" ? "opencode/big-pickle" : "1.0.0" };
        const id = args[args.indexOf("-s") + 1];
        const sessions = outcome === "matching" ? [id] : outcome === "conflicting" ? [id, "other"] :
          outcome === "different" ? ["other"] : [];
        return { ok: true, stdout: sessions.map((sessionID) => JSON.stringify({ type: "step_finish", sessionID })).join("\n") };
      },
    });
    const r = await a.start({ prompt: "review", model: "opencode/big-pickle" }, outcome);
    assert.equal(r.reviewResumeVerified, outcome === "matching");
  }
});
