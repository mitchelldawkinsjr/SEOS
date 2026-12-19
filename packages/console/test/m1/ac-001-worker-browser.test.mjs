import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeHeartbeatFixture, requireCliLoggedIn, startControlPlane, workersV2 } from "../../../../test/m1/fixtures.mjs";

test.skip("AC-001 WS3: authenticated worker roster is readable per worker at phone width", async (t) => {
  const { createServer } = await import("vite");
  const { chromium, expect } = await import("@playwright/test");
  const cp = await startControlPlane();
  t.after(() => cp.stop());
  const rows = [
    makeHeartbeatFixture({ id: "mac-alpha", hostname: "studio-alpha", busy: true }),
    makeHeartbeatFixture({ id: "mac-beta", hostname: "studio-beta", clis: { claude: false } }),
  ];
  for (const body of rows) {
    assert.equal((await cp.request("/v1/workers/v2/heartbeat", { method: "POST", body })).status, 200);
  }
  const roster = await workersV2(cp);
  assert.equal(roster.length, 2);
  requireCliLoggedIn(roster.find((row) => row.id === "mac-alpha"), "claude", true);
  requireCliLoggedIn(roster.find((row) => row.id === "mac-beta"), "claude", false);
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    server: { host: "127.0.0.1", port: 0 },
  });
  t.after(() => server.close());
  await server.listen();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  await page.addInitScript(({ apiUrl, token }) => {
    window.__SEOS__ = { apiUrl, token };
  }, { apiUrl: cp.baseUrl, token: cp.token });
  const fetched = page.waitForResponse((response) =>
    response.url() === cp.baseUrl + "/v1/workers/v2" && response.status() === 200
  );
  await page.goto(server.resolvedUrls.local[0]);
  assert.deepEqual((await (await fetched).json()).workers, roster);
  const strip = page.getByRole("region", { name: "Worker health" });
  await expect(strip).toBeVisible();
  for (const [hostname, activity, login] of [
    ["studio-alpha", /busy/i, /logged in|signed in|authenticated/i],
    ["studio-beta", /idle/i, /logged out|signed out|login needed|login required/i],
  ]) {
    const chip = strip.locator(".worker-chip").filter({ hasText: hostname });
    await expect(chip).toHaveCount(1);
    await expect(chip).toBeVisible();
    await expect(chip).toContainText(activity);
    await expect(chip).toContainText(/online/i);
    await expect(chip).toContainText(login);
    await expect(chip).toContainText(/\d+\s*[smh]\s+ago/i);
    const box = await chip.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 376, hostname + " fits phone viewport");
    assert.ok(await chip.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), hostname + " has no clipped content");
  }
});
