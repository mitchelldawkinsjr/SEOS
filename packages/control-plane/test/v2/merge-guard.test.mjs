import { test } from "node:test";
import assert from "node:assert/strict";
import { approvedMergeHead, mergePrNumber } from "../../src/v2/merge-guard.mjs";

const sha = "a".repeat(40), next = "b".repeat(40);
const ws = { id: "w", state: "awaiting_merge", prRef: "https://github.com/acme/repo/pull/1" };
const approval = { accepted: true, headSha: sha, prRef: ws.prRef };
const pr = { ok: true, state: "open", headSha: sha };
const store = (v = approval, current = ws) => ({ getWorkstream: () => current, latestReviewVerdict: () => v });

test("auto-merge requires latest approval of exact open PR HEAD", () => {
  assert.deepEqual(approvedMergeHead(store(), ws, pr), { ok: true, sha });
  for (const v of [null, { ...approval, accepted: false }, { accepted: true }, { ...approval, prRef: "other" }, { ...approval, structured: { reviewedCommit: next, coverageComplete: true } }]) {
    assert.equal(approvedMergeHead(store(v), ws, pr).ok, false);
  }
  for (const p of [null, { ...pr, headSha: next }, { ...pr, headSha: null }, { ...pr, state: "closed" }]) assert.equal(approvedMergeHead(store(), ws, p).ok, false);
  assert.equal(approvedMergeHead(store(approval, { ...ws, state: "changes_requested" }), ws, pr).ok, false);
});
test("PR ref must identify the approved repository", () => {
  assert.equal(mergePrNumber(ws.prRef, "acme/repo"), 1);
  assert.equal(mergePrNumber("acme/repo#1", "acme/repo"), 1);
  assert.equal(mergePrNumber(ws.prRef, "other/repo"), null);
  assert.equal(mergePrNumber("https://evil.test/acme/repo/pull/1", "acme/repo"), null);
});
