import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateRouteCase, loadRouteCases } from "../src/index.mjs";

test("route fixtures match expected decisions", () => {
  for (const c of loadRouteCases()) {
    const result = evaluateRouteCase(c);
    if (c.expectedLogicalWakes != null) {
      assert.equal(result.expectedLogicalWakes, c.expectedLogicalWakes);
    } else if (c.expected) {
      assert.equal(result.decision, c.expected, c.id);
    }
  }
});
