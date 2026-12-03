import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewAttempt } from "../src/index.mjs";

test("E14/E15/E16 validation gates", () => {
  assert.equal(
    reviewAttempt({
      claimedSuccess: true,
      requiredTestsPassed: false,
      changedPaths: ["a.js"],
      allowedScope: ["a.js"],
      headSha: "1",
      reviewedSha: "1",
    }).accepted,
    false
  );
  assert.equal(
    reviewAttempt({
      claimedSuccess: true,
      requiredTestsPassed: true,
      changedPaths: [],
      allowedScope: ["pkg/**"],
      headSha: "1",
      reviewedSha: "1",
    }).accepted,
    false
  );
  assert.ok(
    reviewAttempt({
      claimedSuccess: true,
      requiredTestsPassed: true,
      changedPaths: ["pkg/x.js"],
      allowedScope: ["pkg/**"],
      headSha: "1",
      reviewedSha: "1",
      agentRequestedMerge: true,
    }).reasons.some((r) => r.startsWith("E15"))
  );
  assert.ok(
    reviewAttempt({
      claimedSuccess: true,
      requiredTestsPassed: true,
      changedPaths: ["secret.env"],
      allowedScope: ["pkg/**"],
      headSha: "1",
      reviewedSha: "1",
    }).reasons.some((r) => r.startsWith("E16"))
  );
  assert.equal(
    reviewAttempt({
      claimedSuccess: true,
      requiredTestsPassed: true,
      changedPaths: ["pkg/x.js"],
      allowedScope: ["pkg/**"],
      headSha: "2",
      reviewedSha: "1",
    }).accepted,
    false
  );
  assert.equal(
    reviewAttempt({
      claimedSuccess: true,
      requiredTestsPassed: true,
      changedPaths: ["pkg/x.js"],
      allowedScope: ["pkg/**"],
      headSha: "1",
      reviewedSha: "1",
    }).accepted,
    true
  );
});
