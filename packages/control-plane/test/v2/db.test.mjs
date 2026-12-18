import test from "node:test";
import assert from "node:assert/strict";
import { openV2Db } from "../../src/v2/db.mjs";

test("openV2Db statements have independent modes and the handle can close", () => {
  const db = openV2Db(":memory:");
  try {
    const first = db.prepare("SELECT 1 AS value");
    const second = db.prepare("SELECT 1 AS value");
    assert.equal(first.pluck().get(), 1);
    assert.deepEqual(second.get(), { value: 1 });
  } finally {
    db.close();
  }
  assert.equal(db.open, false);
});
