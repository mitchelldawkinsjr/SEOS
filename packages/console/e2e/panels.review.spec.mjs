// The two reviewed routes use the same fixture, viewport and PNG as the report.
import { test, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CONSOLE_ROUTES, VIEWPORTS } from "../test/fixtures/m1-console-fixture.mjs";
import { installFixtureRoutes, REVIEW_PAGES, runTwoPageReview } from "../src/ws2-review/index.mjs";

const OUT = fileURLToPath(new URL("../review/out/", import.meta.url));

test("Runtime and epic workspace review", async ({ browser, baseURL }) => {
  test.setTimeout(120_000);
  await runTwoPageReview({
    browser,
    baseUrl: baseURL,
    screenshotDir: OUT,
    reportPath: `${OUT}ws2-review.json`,
    markdownPath: `${OUT}ws2-review.md`,
  });
});

for (const vp of VIEWPORTS) {
  test.describe(`panels at ${vp.name} width`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    for (const pg of CONSOLE_ROUTES) {
      if (REVIEW_PAGES.includes(pg.name)) continue;
      test(`${pg.name} reads cleanly`, async ({ page }) => {
        const consoleErrors = [];
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });
        page.on("pageerror", (err) => consoleErrors.push(String(err)));

        await installFixtureRoutes(page.context());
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

        expect(consoleErrors, `console errors on ${pg.path} (${vp.name}): ${consoleErrors.join("\n")}`).toEqual([]);
      });
    }
  });
}
