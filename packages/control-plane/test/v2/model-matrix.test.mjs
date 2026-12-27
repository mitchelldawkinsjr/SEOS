import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Store } from "../../src/v2/store.mjs";
import { mapRoleToMatrixIntent, escalateIntent } from "@seos/core/scheduler";

test("owner matrix persists, rejects paid or unknown routes and stale edits", (t) => {
  const previousCursorLive = process.env.SEOS_V2_CURSOR_LIVE;
  delete process.env.SEOS_V2_CURSOR_LIVE;
  t.after(() => {
    if (previousCursorLive === undefined) delete process.env.SEOS_V2_CURSOR_LIVE;
    else process.env.SEOS_V2_CURSOR_LIVE = previousCursorLive;
  });
  const dir = mkdtempSync(join(tmpdir(), "seos-matrix-"));
  const dbPath = join(dir, "matrix.sqlite");
  let store = createV2Store(dbPath);
  try {
    const initial = store.getModelMatrix();
    assert.equal(initial.revision, 0);
    assert.equal(initial.rows.find((r) => r.role === "Routine implementation").label, "DeepSeek Flash");
    for (const overrides of [{ "Routine implementation": "Ergo" }, { "Verification runner": "DeepSeek Flash" }, { Unknown: "DeepSeek Flash" }]) {
      assert.throws(() => store.setModelMatrix({ revision: 0, overrides }), (e) => e.status === 400);
    }
    assert.throws(() => store.setModelMatrix({ revision: 0, overrides: {}, actor: "agent:reviewer" }), (e) => e.status === 403);
    const saved = store.setModelMatrix({ revision: 0, overrides: { "Higher-risk implementation": "DeepSeek Flash", "Escalation step 2": "GPT-6.2 Sol" } });
    assert.equal(saved.revision, 1);
    assert.throws(() => store.setModelMatrix({ revision: 0, overrides: {} }), (e) => e.status === 409);
    store.close();
    store = createV2Store(dbPath);
    const matrix = store.getModelMatrix();
    assert.deepEqual(matrix.overrides, saved.overrides);
    const initialIntent = mapRoleToMatrixIntent("implementer", { matrix: matrix.overrides });
    const first = escalateIntent(initialIntent, matrix.overrides);
    assert.equal(first.label, "GLM 5.3");
    assert.equal(escalateIntent(first, matrix.overrides).label, "GPT-6.2 Sol");
    for (const tier of ["daily", "complex"]) {
      const flash = mapRoleToMatrixIntent("implementer", { tier, matrix: matrix.overrides });
      assert.equal(flash.label, "DeepSeek Flash");
      assert.equal(escalateIntent(flash, matrix.overrides).label, "GLM 5.3");
      assert.equal(escalateIntent(escalateIntent(flash, matrix.overrides), matrix.overrides).label, "GPT-6.2 Sol");
    }
    assert.equal(Object.keys(store.setModelMatrix({ revision: 1, overrides: {} }).overrides).length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
