import { test } from "node:test";
import assert from "node:assert/strict";
import { createControlPlaneClient } from "../src/client.mjs";

test("createControlPlaneClient retries transient fetch failures", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls < 3) {
      throw new TypeError("fetch failed");
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ ok: true, n: calls });
      },
    };
  };
  const client = createControlPlaneClient({
    baseUrl: "http://example.test",
    token: "t",
    fetchImpl,
    retries: 4,
    retryMs: 1,
  });
  const data = await client.healthz();
  assert.equal(data.ok, true);
  assert.equal(calls, 3);
});

test("createControlPlaneClient times out hung requests and retries", async () => {
  let calls = 0;
  const fetchImpl = (_url, { signal }) => {
    calls += 1;
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  };
  const client = createControlPlaneClient({
    baseUrl: "http://example.test",
    fetchImpl,
    retries: 2,
    retryMs: 1,
    timeoutMs: 20,
  });
  // AbortSignal.timeout is unref'd; a real socket would keep the loop alive.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(client.healthz(), (e) => e.name === "TimeoutError");
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(calls, 2);
});
