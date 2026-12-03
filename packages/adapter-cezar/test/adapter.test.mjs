import { test } from "node:test";
import assert from "node:assert/strict";
import { CEZAR_PIN, createCezarAdapter } from "../src/index.mjs";

test("Cezar pin is locked to v0.20.0", () => {
  assert.equal(CEZAR_PIN.npm, "cezar-run@0.20.0");
  assert.equal(CEZAR_PIN.commit, "2e6b2fd53c779f03d99cb81ffe0c579a53102ae3");
});

test("Cezar adapter fails closed without live base URL", async () => {
  const a = createCezarAdapter({ live: false, baseUrl: "" });
  const start = await a.start({ prompt: "hi" }, "corr_1");
  assert.equal(start.ok, false);
  assert.equal(start.pin.npm, CEZAR_PIN.npm);
});

test("Cezar adapter posts /api/v1/runs when live", async () => {
  const calls = [];
  const a = createCezarAdapter({
    live: true,
    baseUrl: "http://cezar.local",
    fetchImpl: async (url, init) => {
      calls.push({
        url,
        method: init?.method || "GET",
        body: init?.body ? JSON.parse(init.body) : null,
      });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: "run_1", status: "queued" }),
      };
    },
  });
  const start = await a.start({ prompt: "hi" }, "corr_live");
  assert.equal(start.ok, true);
  assert.equal(start.runRef, "run_1");
  const post = calls.find((c) => c.url.endsWith("/api/v1/runs") && c.method === "POST");
  assert.ok(post);
  assert.equal(post.body.task, "hi");
  assert.equal(post.body.workflow, "quick-task");
  assert.equal(post.body.correlationId, "corr_live");
  const again = await a.start({ prompt: "hi" }, "corr_live");
  assert.equal(again.runRef, "run_1");
  assert.equal(again.reused, true);
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
  const looked = await a.lookup("corr_live");
  assert.equal(looked.ok, true);
  assert.equal(looked.runRef, "run_1");
});
