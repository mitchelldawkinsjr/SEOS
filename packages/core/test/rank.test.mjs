import { test } from "node:test";
import assert from "node:assert/strict";
import { rankReadyWorkstreams, selectReadyWorkstreams } from "../src/index.mjs";

test("C2 rankReadyWorkstreams defers park/reject and admits retain", () => {
  const workstreams = [
    { id: "ws_a", state: "ready" },
    { id: "ws_b", state: "ready" },
    { id: "ws_c", state: "running" },
  ];
  const ranked = rankReadyWorkstreams(workstreams, {
    maxConcurrent: 3,
    evaluate: ({ workstreamId } = {}) => {
      // evaluate receives signal object; use byWorkstream override via closure
      return { decision: "retain_current", reason: "ok" };
    },
  });
  assert.equal(ranked.admit.length, 2);
  assert.equal(ranked.deferred.length, 0);

  const deferred = rankReadyWorkstreams(workstreams, {
    maxConcurrent: 3,
    routeSignals: {
      byWorkstreamId: {
        ws_a: { quotaConfidence: "unknown", paidAllowed: false },
      },
    },
    evaluate: (signal) => {
      if (signal.quotaConfidence === "unknown" && !signal.paidAllowed) {
        return { decision: "park", reason: "unknown quota", code: "E09" };
      }
      return { decision: "retain_current" };
    },
  });
  // byWorkstreamId merges into signal — need evaluate to see it.
  // Our rank merges byWorkstreamId into signal, so ws_a gets park.
  assert.ok(deferred.deferred.some((d) => d.workstream.id === "ws_a"));
  assert.ok(deferred.admit.some((a) => a.workstream.id === "ws_b"));
});

test("selectReadyWorkstreams still respects concurrency slots", () => {
  const list = [
    { id: "1", state: "ready" },
    { id: "2", state: "ready" },
    { id: "3", state: "leased" },
  ];
  assert.equal(selectReadyWorkstreams(list, { maxConcurrent: 2 }).length, 1);
});

test("stuck repairs take the free slot before new work", () => {
  const workstreams = [
    { id: "ws_a", key: "A", state: "ready" },
    { id: "ws_z", key: "Z", state: "ready" },
    { id: "ws_r1", state: "running" },
    { id: "ws_r2", state: "running" },
  ];
  const evaluate = () => ({ decision: "retain_current" });
  assert.deepEqual(rankReadyWorkstreams(workstreams, { maxConcurrent: 3, evaluate }).admit.map((x) => x.workstream.id), ["ws_a"]);
  const ranked = rankReadyWorkstreams(workstreams, { maxConcurrent: 3, evaluate, firstIds: new Set(["ws_z"]) });
  assert.deepEqual(ranked.admit.map((x) => x.workstream.id), ["ws_z"]);
});
