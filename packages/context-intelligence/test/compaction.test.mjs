import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateCompaction, restoreAfterCompaction } from "../src/compaction.mjs";

test("E31: checkpoint required; failure parks; restore keeps cursor", () => {
  assert.equal(
    evaluateCompaction({ usableFraction: 0.9, checkpointOk: false }).action,
    "park"
  );
  const compact = evaluateCompaction({ usableFraction: 0.9, checkpointOk: true });
  assert.equal(compact.action, "compact");
  assert.equal(compact.includeCharge, true);

  const bad = restoreAfterCompaction({ acceptance: null, evidence: [] });
  assert.equal(bad.action, "park");

  const ok = restoreAfterCompaction({
    acceptance: "done",
    evidence: ["test.log"],
    ackCursor: 12,
    unackedEventIds: ["evt_x"],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.ackCursor, 12);
  assert.deepEqual(ok.unackedEventIds, ["evt_x"]);
});
