import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCezarAdapter, createFileCorrelationStore } from "../src/index.mjs";

test("file correlation store survives new adapter instances", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cezar-corr-"));
  const path = join(dir, "ledger.json");
  try {
    const calls = [];
    const a1 = createCezarAdapter({
      live: true,
      baseUrl: "http://cezar.local",
      correlationStore: createFileCorrelationStore(path),
      fetchImpl: async (_url, init) => {
        calls.push(init?.method || "GET");
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: "run_durable" }),
        };
      },
    });
    const first = await a1.start({ prompt: "hi" }, "corr_d");
    assert.equal(first.runRef, "run_durable");

    const a2 = createCezarAdapter({
      live: true,
      baseUrl: "http://cezar.local",
      correlationStore: createFileCorrelationStore(path),
      fetchImpl: async () => {
        throw new Error("must not call upstream on reuse");
      },
    });
    const second = await a2.start({ prompt: "hi" }, "corr_d");
    assert.equal(second.runRef, "run_durable");
    assert.equal(second.reused, true);
    const looked = await a2.lookup("corr_d");
    assert.equal(looked.ok, true);
    assert.equal(looked.runRef, "run_durable");
    assert.equal(calls.filter((m) => m === "POST").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
