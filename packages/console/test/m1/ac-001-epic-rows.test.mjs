import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startControlPlane } from "../helpers/control-plane.mjs";
import { seedEpicRows } from "../helpers/builders.mjs";
import { browserMissing } from "../fixtures/browser.mjs";

test.skip("AC-001: legacy links load one accurate Epics row per epic at desktop and phone widths", { skip: browserMissing }, async (t) => {
  const { createServer } = await import("vite");
  const { chromium, expect } = await import("@playwright/test");
  const control = await startControlPlane({ env: { SEOS_V2_ENABLED: "1" } });
  t.after(() => control.stop());
  const fixtures = await seedEpicRows(control);
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    server: { host: "127.0.0.1", port: 0, watch: { ignored: () => true } },
  });
  t.after(() => server.close());
  await server.listen();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.addInitScript(({ apiUrl, token }) => {
    window.__SEOS__ = { apiUrl, token };
  }, { apiUrl: control.baseUrl, token: control.token });
  const base = server.resolvedUrls.local[0];
  await page.goto(`${base}portfolio`);
  await expect(page).toHaveURL(`${base}epics`);
  await expect(page.getByRole("heading", { name: "Epics", exact: true, level: 1 })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/portfolio/i);

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const table = page.getByRole("table");
    await expect(table.getByRole("row").filter({ has: page.getByRole("cell") })).toHaveCount(fixtures.length);
    for (const fixture of fixtures) {
      const row = table.getByRole("row").filter({ has: page.getByRole("link", { name: fixture.title, exact: true }) });
      await expect(row).toHaveCount(1);
      const link = row.getByRole("link", { name: fixture.title, exact: true });
      await expect(link).toHaveAttribute("href", `/epics/${fixture.id}`);
      await expect(link).toBeVisible();
      await expect(row.getByText(fixture.repo, { exact: true })).toBeVisible();
      await expect(row).toContainText(new RegExp(`\\b${fixture.milestone}\\b`));
      for (const [state, count] of Object.entries(fixture.counts)) {
        const label = state.replaceAll("_", "[ _-]");
        await expect(row).toContainText(new RegExp(`(?:${label}\\s*:?\\s*${count}\\b|\\b${count}\\s*${label})`, "i"));
      }
      await expect(row).toContainText(fixture.ownerAttention);
      // Links must remain tappable even if the table has its own horizontal scroll.
      await link.scrollIntoViewIfNeeded();
      await expect(link).toBeInViewport();
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      `Epics page must not overflow the ${width}px viewport`);
  }
  await page.getByRole("link", { name: fixtures[0].title, exact: true }).click();
  await expect(page).toHaveURL(`${base}epics/${fixtures[0].id}`);
  await expect(page.getByRole("heading", { name: fixtures[0].title, exact: true, level: 1 })).toBeVisible();
});
