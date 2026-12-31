import { test } from "node:test";
import assert from "node:assert/strict";
import { createCursorAdapter, cursorLaunchFailure, resolveCursorModel } from "../src/index.mjs";

function fakeSdk({ status = "finished", result = "done", throwOnCreate = null, hang = false } = {}) {
  const calls = { create: [], send: [], cancelled: 0 };
  const sdk = {
    Agent: {
      async create(opts) {
        calls.create.push(opts);
        if (throwOnCreate) throw throwOnCreate;
        return {
          agentId: "agent_1",
          async send(prompt) {
            calls.send.push(prompt);
            return {
              id: "run_1",
              wait: () => (hang ? new Promise(() => {}) : Promise.resolve({ id: "run_1", status, result })),
              async cancel() { calls.cancelled += 1; },
            };
          },
        };
      },
    },
  };
  return { calls, loadSdk: async () => sdk };
}

const intent = { cwd: "/tmp/wt", prompt: "do it", workstreamKey: "ws-1" };

test("resolves Composer labels and model ids", () => {
  assert.equal(resolveCursorModel({}).modelId, "composer-2.5");
  assert.equal(resolveCursorModel({ label: "Composer Fast" }).modelId, "composer-2.5-fast");
  assert.equal(resolveCursorModel({ model: "composer-2.5" }).label, "Composer");
  assert.equal(resolveCursorModel({ model: "gpt-6.2-sol" }).ok, false);
});

test("runs a local agent in the worktree and is idempotent per correlation id", async () => {
  const { calls, loadSdk } = fakeSdk();
  const a = createCursorAdapter({ live: true, apiKey: "k", loadSdk });
  const r = await a.start(intent, "corr_1");
  assert.equal(r.ok, true);
  assert.equal(r.runRef, "run_1");
  assert.equal(r.reviewResumeVerified, false, "creating an agent is not proof of resumable reviewer identity");
  assert.equal(r.model, "composer-2.5");
  assert.deepEqual(calls.create[0].local, { cwd: "/tmp/wt" });
  assert.equal(calls.create[0].idempotencyKey, "corr_1");
  assert.deepEqual(calls.send, ["do it"]);
  assert.equal(await a.start(intent, "corr_1"), r);
  assert.equal(calls.create.length, 1);
});

test("fails closed without a key, without live, or without a worktree", async () => {
  const { loadSdk } = fakeSdk();
  assert.equal((await createCursorAdapter({ live: true, apiKey: "", loadSdk }).start(intent, "c")).code, "cursor_not_configured");
  assert.equal((await createCursorAdapter({ live: false, apiKey: "k", loadSdk }).start(intent, "c")).code, "live_disabled");
  assert.equal((await createCursorAdapter({ live: true, apiKey: "k", loadSdk }).start({ prompt: "x" }, "c")).code, "launch_failed");
});

test("maps rate limits, errors and timeouts to worker codes", async () => {
  class RateLimitError extends Error {}
  let r = await createCursorAdapter({ live: true, apiKey: "k", ...fakeSdk({ throwOnCreate: new RateLimitError("slow down") }) }).start(intent, "c1");
  assert.equal(r.code, "rate_limited");
  r = await createCursorAdapter({ live: true, apiKey: "k", ...fakeSdk({ status: "error", result: "boom" }) }).start(intent, "c2");
  assert.equal(r.code, "launch_failed");
  assert.equal(r.runRef, "run_1");
  const hung = fakeSdk({ hang: true });
  r = await createCursorAdapter({ live: true, apiKey: "k", loadSdk: hung.loadSdk }).start({ ...intent, timeoutMs: 10 }, "c3");
  assert.equal(r.code, "timeout");
  assert.equal(hung.calls.cancelled, 1);
  assert.equal(cursorLaunchFailure({ status: 401, message: "bad key" }).code, "cursor_auth");
  assert.equal(cursorLaunchFailure(new Error("Usage limit reached for this month")).code, "rate_limited");
});
