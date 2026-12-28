import { test } from "node:test";
import assert from "node:assert/strict";
import { findNeedsReview, findStuck, groupEventsByWorkstream, parkReason } from "../src/analysis.mjs";
import { NOW, fixture } from "./fake-control-plane.mjs";

const { workstreams, events } = fixture();
const byWs = groupEventsByWorkstream(events);

test("stuck: parked streams carry their park reason and a suggestion", () => {
  const stuck = findStuck(workstreams, byWs, { now: NOW });
  const al = stuck.find((s) => s.key === "AL");
  assert.equal(al.kind, "parked");
  assert.equal(al.reason.code, "launch_failures");
  assert.equal(al.suggested.action, "seos_resume");

  const am = stuck.find((s) => s.key === "AM");
  assert.equal(am.reason.code, "repair_limit");
  assert.equal(am.suggested.action, "seos_allow_fixup");
});

test("stuck: an active stream silent past staleMinutes is frozen; merged and busy ones are not", () => {
  const stuck = findStuck(workstreams, byWs, { now: NOW, staleMinutes: 120 });
  const an = stuck.find((s) => s.key === "AN");
  assert.equal(an.kind, "frozen");
  assert.equal(an.leaseExpired, true);
  assert.equal(an.idleMinutes, 300);
  assert.deepEqual(stuck.map((s) => s.key).sort(), ["AL", "AM", "AN"]);
  assert.equal(findStuck(workstreams, byWs, { now: NOW, staleMinutes: 400 }).some((s) => s.key === "AN"), false);
});

test("stuck: an owner-only park gets no steward action", () => {
  const park = parkReason([{ type: "blocker", createdAt: "x", payload: { code: "paused" } }]);
  const ws = [{ id: "w", key: "P", role: "implementer", state: "waiting_human", updatedAt: new Date(NOW).toISOString() }];
  const [item] = findStuck(ws, new Map([["w", [{ type: "blocker", createdAt: "x", payload: { code: "paused" } }]]]), { now: NOW });
  assert.equal(park.code, "paused");
  assert.equal(item.suggested.action, null);
});

test("needs review: rejected, fixup finished, reviewer idle -> re-run the reviewer", () => {
  const items = findNeedsReview(workstreams, byWs, { now: NOW });
  assert.deepEqual(items.map((i) => i.key), ["AK"]);
  const ak = items[0];
  assert.equal(ak.lastReview.reviewedSha, "d7a611d");
  assert.equal(ak.reviewer.key, "AO");
  assert.deepEqual(ak.suggested, { action: "seos_rerun", workstreamId: "ws_ao", note: "Re-run reviewer AO on the new commits." });
});

test("needs review: skipped inside the grace window and when a newer verdict exists", () => {
  assert.equal(findNeedsReview(workstreams, byWs, { now: NOW, graceMinutes: 60 }).length, 0);
  const withApproval = groupEventsByWorkstream([
    ...events,
    { id: "e_new", sequence: 99, type: "review_verdict", workstreamId: "ws_ak", createdAt: new Date(NOW - 10 * 60_000).toISOString(), payload: { accepted: true } },
  ]);
  assert.equal(findNeedsReview(workstreams, withApproval, { now: NOW }).length, 0);
});

test("stuck: without the waiting feed, a scope park still lists the files its own event names", () => {
  const ws = { ...workstreams.find((w) => w.id === "ws_al") };
  const event = { type: "blocker", workstreamId: ws.id, createdAt: new Date(NOW).toISOString(), payload: { code: "scope_gap", summary: "needs files", paths: ["package.json"] } };
  const [al] = findStuck([ws], new Map([[ws.id, [event]]]), { now: NOW });
  assert.deepEqual(al.needsScope, { files: ["package.json"] });
  assert.match(al.suggested.note, /package\.json.*then widen the scope and resume/);
});
