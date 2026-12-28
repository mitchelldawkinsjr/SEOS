// The two reviewed routes use the same fixture, viewport and PNG as the report.
import { checkPanel, watchPanelErrors } from "../src/ws1-page/panel-checks.mjs";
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
        const consoleErrors = watchPanelErrors(page);
        await installFixtureRoutes(page.context());
        await page.goto(pg.path);
        // Wait for every panel to leave its loading state.
        await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
        await expect(page.getByText("Fetching control-plane state…")).toHaveCount(0, { timeout: 15_000 });

        mkdirSync(`${OUT}${vp.name}`, { recursive: true });
        await page.screenshot({ path: `${OUT}${vp.name}/${pg.name}.png`, fullPage: true });

        await checkPanel(page, consoleErrors);
      });
    }
  });
}
