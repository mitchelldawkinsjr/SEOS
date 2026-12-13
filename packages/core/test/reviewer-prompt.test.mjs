import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLaunchIntent } from "../src/scheduler.mjs";

const FINDING_ID = /^F-\d{3,}$/; // validateReviewResult's rule in @seos/execution-contracts

test("re-review prompt never hands the reviewer a missing or invalid finding id", () => {
  const priorReview = {
    accepted: false,
    kind: "conflict",
    findings: [
      { id: null, severity: "blocker", issue: "merge conflict with base" },
      { id: "F-1", severity: "P1", path: "src/a.ts", issue: "short id" },
      { id: "F-002", severity: "P1", path: "src/b.ts", issue: "valid id" },
      { id: "F-002", severity: "P2", path: "src/c.ts", issue: "duplicate id" },
    ],
  };
  const store = {
    getEpic: () => ({ id: "e", repo: "acme/x", objective: "" }),
    getApprovedPlan: () => ({ plan: { workstreams: [{ key: "A" }, { key: "R", reviewsKey: "A" }] } }),
    listWorkstreams: () => [{ id: "ws_a", key: "A", title: "A", prRef: "https://github.com/acme/x/pull/1", branch: "seos/A" }],
    latestSession: () => null,
    latestVerification: () => null,
    latestReviewVerdict: () => priorReview,
    activeRules: () => [],
  };
  const ws = { id: "ws_r", key: "R", epicId: "e", role: "reviewer", state: "ready", title: "R" };
  const { prompt } = buildLaunchIntent(store, ws, { role: "Reviewer", label: "Sonnet 5.5", provider: "Claude" });

  const prior = prompt.split("Prior findings:\n")[1].split("\n").filter((l) => l.startsWith("- "));
  const ids = prior.map((l) => l.slice(2).split(" ")[0]);
  assert.equal(ids.length, 4);
  for (const id of ids) assert.match(id, FINDING_ID);
  assert.equal(new Set(ids).size, ids.length, "ids are unique");
  assert.deepEqual(ids, ["F-001", "F-003", "F-002", "F-004"]);
  assert.doesNotMatch(prompt, /^- \?/m);
  assert.match(prompt, /Every finding id must be "F-" followed by 3 or more digits \(F-001, F-002, \.\.\.\)/);
  assert.match(prompt, /"id":"F-001"/);
});
