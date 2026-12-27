import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reviewRoute } from "../../src/ws2-review/review.mjs";

test("Runtime waits for the transcript and refuses capture when it stays empty", async (t) => {
  const screenshotDir = mkdtempSync(join(tmpdir(), "ws2-ready-"));
  t.after(() => rmSync(screenshotDir, { recursive: true, force: true }));
  let deliver = false;
  let captures = 0;
  let transcript = "";
  const document = {
    body: { innerText: "Runtime launch-m1-live" },
    querySelectorAll: () => [],
    querySelector: () => ({ innerText: transcript }),
  };
  const page = {
    goto: async () => {},
    waitForSelector: async () => {},

    evaluate: async () => {},
    async waitForFunction(predicate, data, settings) {
      assert.equal(settings.timeout, 1000);
      const ready = Function("document", "getComputedStyle", "data",
        "return (" + predicate + ")(data)");
      const style = () => ({ color: "#123", fontFamily: "sans-serif" });
      if (ready(document, style, data)) return;
      if (!deliver) throw new Error("transcript timeout");
      transcript = "first event";
      assert.ok(ready(document, style, data));
    },
    async screenshot() {
      captures++;
      assert.ok(transcript, "captured before transcript");
      throw new Error("capture reached");
    },
  };
  const options = {
    browser: { newContext: async () => ({ newPage: async () => page, close: async () => {} }) },
    baseUrl: "http://fixture.test",
    path: "/runtime",
    pageName: "runtime",
    viewport: { name: "desktop", width: 1440, height: 900 },
    fixture: {
      launches: [{ id: "launch-m1-live", state: "claimed" }],
      responses: { "/v1/remote-launches/launch-m1-live/events": { events: [{ text: "first event" }] } },
    },
    installRoutes: async () => {},
    screenshotDir,
    timeout: 1000,
  };
  await assert.rejects(reviewRoute(options), /transcript timeout/);
  assert.equal(captures, 0);
  deliver = true;
  await assert.rejects(reviewRoute(options), /capture reached/);
  assert.equal(captures, 1);
});
