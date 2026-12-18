/**
 * Panel review: opens every Command Center page at desktop and phone width, saves a
 * screenshot of each, and fails on the problems a reviewer would otherwise have to spot
 * by eye. The screenshots plus review/CHECKLIST.md are what a review agent reads.
 *
 * Run with a control plane on VITE_API_URL (mock mode is fine):
 *   npx playwright test -c playwright.config.mjs panels.review
 * Screenshots land in review/out/<viewport>/<page>.png (git-ignored).
 */
import { test, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";

const PAGES = [
  { name: "home", path: "/" },
  { name: "epics", path: "/epics" },
  { name: "economics", path: "/economics" },
  { name: "context", path: "/context" },
  { name: "needs-you", path: "/needs-you" },
  { name: "runtime", path: "/runtime" },
  { name: "inbox", path: "/inbox" },
  { name: "plane", path: "/integrations/plane" },
  { name: "settings", path: "/settings" },
];

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
];

const OUT = new URL("../review/out/", import.meta.url).pathname;

for (const vp of VIEWPORTS) {
  test.describe(`panels at ${vp.name} width`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    for (const pg of PAGES) {
      test(`${pg.name} reads cleanly`, async ({ page }) => {
        const consoleErrors = [];
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });
        page.on("pageerror", (err) => consoleErrors.push(String(err)));

        await page.goto(pg.path);
        // Wait for every panel to leave its loading state.
        await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
        await expect(page.getByText("Fetching control-plane state…")).toHaveCount(0, { timeout: 15_000 });

        mkdirSync(`${OUT}${vp.name}`, { recursive: true });
        await page.screenshot({ path: `${OUT}${vp.name}/${pg.name}.png`, fullPage: true });

        // Nothing should push the page sideways on a phone.
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, "page scrolls sideways").toBeLessThanOrEqual(1);

        // Raw values that should have been formatted for a reader.
        const body = await page.locator("main").innerText();
        expect(body, "shows undefined/null/NaN").not.toMatch(/\b(undefined|NaN)\b|\bnull\b(?!\))/);
        expect(body, "shows a raw ISO timestamp").not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
        expect(body, "shows [object Object]").not.toContain("[object Object]");

        // Every table header and button needs a readable name.
        const unnamedButtons = await page
          .locator("main button")
          .evaluateAll((els) => els.filter((b) => !(b.innerText.trim() || b.getAttribute("aria-label"))).length);
        expect(unnamedButtons, "buttons with no name").toBe(0);

        expect(consoleErrors, "console errors").toEqual([]);
      });
    }
  });
}
