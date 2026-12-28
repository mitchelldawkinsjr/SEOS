import assert from "node:assert/strict";
import { test } from "node:test";
import { BROWSER_MISSING_REASON, browserSkipReason } from "./browser.mjs";

const missing = async () => {
  throw new Error("browserType.launch: Executable doesn't exist at /x/chrome-headless-shell");
};

test("browser tests skip only when the browser is not installed", async () => {
  let closed = 0;
  const launch = async () => ({ close: async () => { closed += 1; } });
  assert.equal(await browserSkipReason({ launch, env: {} }), false);
  assert.equal(closed, 1, "the probe must close its browser");
  assert.equal(await browserSkipReason({ launch: missing, env: { CI: "1" } }), BROWSER_MISSING_REASON);
  const crash = async () => { throw new Error("Target page, context or browser has been closed"); };
  assert.equal(await browserSkipReason({ launch: crash, env: {} }), false, "a broken browser must still fail the tests");
});

test("GitHub Actions never skips browser tests", async () => {
  assert.equal(await browserSkipReason({ launch: missing, env: { GITHUB_ACTIONS: "true" } }), false);
});
