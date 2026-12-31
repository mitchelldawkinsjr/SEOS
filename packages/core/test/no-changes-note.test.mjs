import { test } from "node:test";
import assert from "node:assert/strict";
import { noChangesNote, buildLaunchIntent, mapRoleToMatrixIntent } from "../src/scheduler.mjs";

const blocker = (code, extra = {}) => ({ type: "blocker", payload: { code, ...extra } });
const empty = blocker("no_changes");

test("the note follows an empty run until a later run is checked or reviewed", () => {
  assert.equal(noChangesNote(), null);
  assert.equal(noChangesNote([blocker("launch_failed")]), null);
  assert.match(noChangesNote([{ type: "verification", payload: {} }, empty]), /without changing any file/);
  assert.match(noChangesNote([empty, blocker("stale_worker")]), /RETRY/, "a lost worker in between says nothing about the task");
  assert.match(noChangesNote([blocker("launch_failures", { cause: "no_changes" })]), /RETRY/);
  assert.equal(noChangesNote([empty, { type: "verification", payload: { status: "failed" } }, blocker("verification_failed")]), null);
  assert.equal(noChangesNote([empty, { type: "review_verdict", payload: { accepted: false } }]), null);
});

test("reviewers never get the note", () => {
  const store = { getEpic: () => ({ repo: "o/r", objective: "" }), workstreamHistory: () => [empty] };
  const prompt = (role) => buildLaunchIntent(store, { id: "ws_12345678", key: "A", epicId: "e", role, title: "T", scopeGlobs: ["src/**"] }, mapRoleToMatrixIntent(role)).prompt;
  assert.match(prompt("implementer"), /RETRY:/);
  assert.doesNotMatch(prompt("reviewer"), /RETRY:/);
});
