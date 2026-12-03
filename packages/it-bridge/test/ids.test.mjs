import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  epicPageId,
  itPageUrl,
  launchPageId,
  sanitizeSlugPart,
  workerPageId,
  workstreamPageId,
} from "../src/ids.mjs";

describe("it-bridge ids", () => {
  it("sanitizes slug parts", () => {
    assert.equal(sanitizeSlugPart("Mac/Worker_01"), "mac-worker-01");
    assert.equal(sanitizeSlugPart(""), "unknown");
  });

  it("builds stable page ids", () => {
    assert.equal(launchPageId("launch_abc"), "seos-launch-launch-abc");
    assert.equal(epicPageId("epic_1"), "seos-epic-epic-1");
    assert.equal(workstreamPageId("ws_9"), "seos-ws-ws-9");
    assert.equal(workerPageId("mac-Mitchells-MacBook-Pro-2"), "seos-worker-mac-mitchells-macbook-pro-2");
  });

  it("builds It page urls", () => {
    assert.equal(
      itPageUrl("seos-launch-x", "http://127.0.0.1:4700"),
      "http://127.0.0.1:4700/p/seos-launch-x",
    );
  });
});
