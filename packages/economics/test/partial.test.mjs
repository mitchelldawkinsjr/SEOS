import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeUsageCase } from "../src/index.mjs";

test("E28/E29: missing cache split stays unknown — never false 100% hit", () => {
  const got = normalizeUsageCase({
    inputTotal: 1000,
    read: null,
    write: null,
    output: 40,
  });
  assert.equal(got.inputTotal, 1000);
  assert.equal(got.inputHit, null);
  assert.equal(got.cacheRead, null);
});

test("E29: overlapping collectors dedupe to one total", () => {
  const got = normalizeUsageCase({
    sameRequestId: "test-1",
    observations: [
      { source: "runtime", inputTotal: 1000 },
      { source: "provider", inputTotal: 1000 },
    ],
  });
  assert.equal(got.inputTotal, 1000);
  assert.equal(got.deduped, true);
});
