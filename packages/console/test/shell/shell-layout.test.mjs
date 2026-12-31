/** The bottom menu is the same fixed bar on every page and screen size, and nothing pushes a page wider than the screen. */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { CONSOLE_ROUTES, M1_EPIC_ID, M1_NOW } from "../fixtures/m1-console-fixture.mjs";
import { buildReviewFixture, installFixtureRoutes } from "../../src/ws2-review/fixture.mjs";
import { startConsoleServer } from "../../src/ws2-review/server.mjs";
import { browserMissing } from "../fixtures/browser.mjs";

// What a failed launch leaves on the timeline: raw output with no place to break a line.
const RAW_OUTPUT = `Launch failed: ${"sHV1MYK29uBgwAWQ3IHp3oEom1pdiLCJ0DRtuYN8kKxjpjoOtBSViPULmaOUxpCJ".repeat(8)}`;
const FIVE = ["Status", "Epics", "Economics", "Needs you", "More"];
const NINE = ["Status", "Epics", "Economics", "Context", "Needs you", "Runtime", "Inbox", "Plane", "Settings"];
const SIZES = [
  { name: "phone", width: 390, height: 844, mobile: true, links: FIVE },
  { name: "unfolded phone", width: 686, height: 829, mobile: true, links: FIVE },
  { name: "tablet", width: 768, height: 1024, mobile: true, links: NINE },
  { name: "laptop", width: 1024, height: 768, mobile: false, links: NINE },
  { name: "desktop", width: 1440, height: 900, mobile: false, links: NINE },
];

let server, browser;
before(async () => {
  if (browserMissing) return;
  server = await startConsoleServer();
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

function liveFixture() {
  const base = buildReviewFixture();
  return {
    resolveFixtureRequest(req) {
      const res = base.resolveFixtureRequest(req);
      if (req.pathname === "/v1/capabilities") return { status: 200, body: { ...res.body, mode: "opencode", mockMode: false } };
      if (req.pathname === `/v1/epics/${M1_EPIC_ID}/timeline`) {
        const failed = { id: "evt-raw", type: "blocker", createdAt: M1_NOW, publication: "published", payload: { summary: RAW_OUTPUT } };
        return { status: 200, body: { events: [...res.body.events, failed] } };
      }
      return res;
    },
  };
}

for (const size of SIZES) {
  test(`on a ${size.name} every page has the bottom menu and fits the screen`, { skip: browserMissing }, async () => {
    // isMobile zooms out to fit a page that is too wide, the way a phone does.
    const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, isMobile: size.mobile, hasTouch: size.mobile });
    try {
      await installFixtureRoutes(context, { fixture: liveFixture() });
      const page = await context.newPage();
      for (const route of CONSOLE_ROUTES) {
        const where = `${route.name} at ${size.width}px`;
        await page.goto(`${server.url}${route.path}`);
        await page.getByRole("heading", { level: 1 }).waitFor();
        await page.getByRole("region", { name: "Worker health" }).waitFor();
        await page.getByText("Fetching control-plane state…").first().waitFor({ state: "detached" });
        if (route.name === "epic-workspace") await page.getByText("Launch failed: sHV1").waitFor();

        const nav = page.getByRole("navigation", { name: "Primary" });
        assert.deepEqual(await nav.getByRole("link").evaluateAll((els) => els.map((a) => a.children[1].textContent)), size.links, where);
        assert.equal(await page.getByRole("navigation").count(), 1, `${where}: one menu`);

        assert.deepEqual(
          await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]),
          [size.width, size.width],
          `${where}: the page is as wide as the screen`,
        );

        // At the very end of the page the bar is still at the bottom edge and covers nothing.
        await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
        const box = await page.evaluate(() => {
          const bar = document.querySelector(".bottom-nav").getBoundingClientRect();
          return { left: bar.left, right: bar.right, top: bar.top, bottom: bar.bottom, content: document.querySelector("main").lastElementChild.getBoundingClientRect().bottom };
        });
        assert.deepEqual([box.left, box.right, Math.round(box.bottom)], [0, size.width, size.height], `${where}: full-width bar at the bottom edge`);
        assert.ok(box.content <= box.top, `${where}: content ends above the menu (${box.content} <= ${box.top})`);
      }
    } finally {
      await context.close();
    }
  });
}
