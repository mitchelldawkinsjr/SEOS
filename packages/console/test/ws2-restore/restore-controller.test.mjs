import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildRestoreRequest,
  canRestoreWorkstream,
  promptAndRestoreWorkstream,
  requestRestoreWorkstream,
} from "../../src/ws2-restore/restore-controller.js";

const config = { apiUrl: "http://127.0.0.1:8787/", token: "owner-token" };

test("WS2 console: only cancelled streams are restorable", () => {
  assert.equal(canRestoreWorkstream({ id: "ws-1", status: "cancelled" }), true);
  assert.equal(canRestoreWorkstream({ id: "ws-1", status: " Cancelled " }), true);
  assert.equal(canRestoreWorkstream({ id: "ws-1", state: "cancelled" }), true);
  for (const status of [
    "ready",
    "running",
    "waiting_human",
    "completed",
    "merged",
    "leased",
    "validating",
    "review",
    "",
  ]) {
    assert.equal(canRestoreWorkstream({ id: "ws-1", status }), false, status);
  }
  assert.equal(canRestoreWorkstream({ id: "ws-1" }), false);
  assert.equal(canRestoreWorkstream(null), false);
});

test("WS2 console: restore request posts owner + trimmed reason with the bearer token", () => {
  const { url, init } = buildRestoreRequest("ws/1", "  Cancelled by mistake  ", config);
  assert.equal(url, "http://127.0.0.1:8787/v1/workstreams/ws%2F1/restore");
  assert.equal(init.method, "POST");
  assert.equal(init.headers.Authorization, "Bearer owner-token");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(init.body), { actor: "owner", reason: "Cancelled by mistake" });
  assert.deepEqual(Object.keys(JSON.parse(init.body)).sort(), ["actor", "reason"]);
});

test("WS2 console: blank reason refuses before any fetch", async () => {
  const calls = [];
  const fetchImpl = async (...args) => {
    calls.push(args);
    return { ok: true, status: 200, text: async () => "{}" };
  };
  for (const reason of ["", "   ", null, undefined]) {
    await assert.rejects(
      () =>
        requestRestoreWorkstream({
          workstreamId: "ws-1",
          reason,
          config,
          fetchImpl,
        }),
      /reason is required/i
    );
  }
  assert.equal(calls.length, 0);
});

test("WS2 console: request resolves with the server workstream and sends exact auth", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ workstream: { id: "ws-1", state: "waiting_human" } }),
    };
  };
  const result = await requestRestoreWorkstream({
    workstreamId: "ws-cancelled-target",
    reason: "Cancelled by mistake",
    config,
    fetchImpl,
  });
  assert.equal(result.workstream.state, "waiting_human");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8787/v1/workstreams/ws-cancelled-target/restore");
  assert.equal(calls[0].init.headers.Authorization, "Bearer owner-token");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    actor: "owner",
    reason: "Cancelled by mistake",
  });
});

test("WS2 console: server refusal surfaces its message/status and does not call onRestored", async () => {
  let restoredCalls = 0;
  const fetchImpl = async () => ({
    ok: false,
    status: 403,
    text: async () => JSON.stringify({ error: "only the owner can restore a cancelled stream", code: "E08" }),
  });
  await assert.rejects(
    () =>
      promptAndRestoreWorkstream({
        workstream: { id: "ws-1", status: "cancelled" },
        promptImpl: () => "try as agent",
        onRestored: () => {
          restoredCalls += 1;
        },
        config,
        fetchImpl,
      }),
    (err) => err.status === 403 && err.body?.code === "E08"
  );
  assert.equal(restoredCalls, 0);
});

test("WS2 console: prompt cancel/blank does no mutation; accepted reason calls onRestored", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ workstream: { id: "ws-cancelled-target", state: "waiting_human" } }),
    };
  };
  let restoredCalls = 0;
  const base = {
    workstream: { id: "ws-cancelled-target", status: "cancelled", title: "Cancelled target" },
    config,
    fetchImpl,
    onRestored: () => {
      restoredCalls += 1;
    },
  };

  const cancelled = await promptAndRestoreWorkstream({ ...base, promptImpl: () => null });
  assert.equal(cancelled.status, "cancelled");
  const blank = await promptAndRestoreWorkstream({ ...base, promptImpl: () => "   " });
  assert.equal(blank.status, "missing-reason");
  assert.equal(calls.length, 0);
  assert.equal(restoredCalls, 0);

  const accepted = await promptAndRestoreWorkstream({
    ...base,
    promptImpl: (message) => {
      assert.match(message, /restoring/i);
      return "Cancelled by mistake";
    },
  });
  assert.equal(accepted.status, "restored");
  assert.equal(accepted.reason, "Cancelled by mistake");
  assert.equal(calls.length, 1);
  assert.equal(restoredCalls, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8787/v1/workstreams/ws-cancelled-target/restore");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    actor: "owner",
    reason: "Cancelled by mistake",
  });
});

test("WS2 console: non-cancelled streams never prompt or mutate", async () => {
  let prompted = 0;
  let fetched = 0;
  const result = await promptAndRestoreWorkstream({
    workstream: { id: "ws-ready", status: "ready" },
    promptImpl: () => {
      prompted += 1;
      return "should not happen";
    },
    requestImpl: async () => {
      fetched += 1;
      return {};
    },
  });
  assert.equal(result.status, "not-cancelled");
  assert.equal(prompted, 0);
  assert.equal(fetched, 0);
});
