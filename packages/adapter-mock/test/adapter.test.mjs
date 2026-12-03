import { test } from "node:test";
import assert from "node:assert/strict";
import { createMockAdapter } from "../src/index.mjs";

test("mock adapter start is idempotent by correlation", async () => {
  const adapter = createMockAdapter();
  const a = await adapter.start({ workstreamId: "w1" }, "corr_1");
  const b = await adapter.start({ workstreamId: "w1" }, "corr_1");
  assert.equal(a.runRef, b.runRef);
  const caps = await adapter.capabilities();
  assert.equal(caps.warmingDefault, false);
});

test("mock adapter parks and wakes once per delivery id", async () => {
  const adapter = createMockAdapter();
  const start = await adapter.start({}, "corr_2");
  await adapter.park(start.runRef);
  const first = await adapter.sendMessage(start.runRef, "d1", { text: "hi" });
  const second = await adapter.sendMessage(start.runRef, "d1", { text: "hi" });
  assert.equal(first.woke, true);
  assert.equal(second.duplicate, true);
});
