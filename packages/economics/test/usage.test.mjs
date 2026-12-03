import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateUsageFixtureCase, loadUsageCases } from "../src/index.mjs";

test("E11: usage fixture cases normalize", () => {
  for (const c of loadUsageCases()) {
    const result = evaluateUsageFixtureCase(c);
    assert.equal(
      result.pass,
      true,
      `${c.id} failed: ${JSON.stringify(result.checks.filter((x) => !x.ok))}`
    );
  }
});
