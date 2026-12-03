import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRuntimeAdapter } from "../src/runtime.mjs";

describe("runtime adapter selection", () => {
  it("defaults to mock", async () => {
    const prev = process.env.SEOS_V2_MODE;
    delete process.env.SEOS_V2_MODE;
    const adapter = await createRuntimeAdapter({ mode: "mock" });
    assert.equal(adapter.name, "mock");
    if (prev === undefined) delete process.env.SEOS_V2_MODE;
    else process.env.SEOS_V2_MODE = prev;
  });

  it("selects owner matrix runtime for opencode mode", async () => {
    const adapter = await createRuntimeAdapter({ mode: "opencode", live: false });
    assert.equal(adapter.name, "matrix");
    const caps = await adapter.capabilities();
    assert.equal(caps.matrix, true);
    assert.equal(caps.liveAuthorized, false);
  });

  it("selects pinned cezar adapter", async () => {
    const adapter = await createRuntimeAdapter({ mode: "cezar" });
    assert.equal(adapter.name, "cezar");
    assert.equal(adapter.pin?.npm, "cezar-run@0.20.0");
  });
});
