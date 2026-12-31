import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { buildReviewFixture, startConsoleServer } from "./src/ws2-review/index.mjs";
import { M1_EPIC_ID, M1_NOW } from "./test/fixtures/m1-console-fixture.mjs";
const label = process.argv[2];
const out = new URL(`../../shots/${label}/`, import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const RAW = "Launch failed: " + "sHV1MYK29uBgwAWQ3IHp3oEom1pdiLCJ0DRtuYN8kKxjpjoOtBSViPULmaOUxpCJ".repeat(8);
const now = new Date().toISOString();
const old = new Date(Date.now() - 36e6).toISOString();
const w = (n, o = {}) => ({ id: `mac-${n}`, busy: false, healthy: true, lastSeenAt: now, meta: { hostname: `mac-mini-${n}` }, claudeLogin: null, cloud: false, work: null, ...o });
const workers = [w(1, { busy: true, work: { kind: "workstream", key: "A", title: "Page screenshots", epicId: M1_EPIC_ID } }), w(2), w(3), w(4, { healthy: false, lastSeenAt: old }), w(5)];
const cloud = { working: 0, waiting: 0, last: { agent: "claude-code", lastSeenAt: old } };
const base = buildReviewFixture();
const answer = (p) => {
  const r = base.resolveFixtureRequest(p);
  if (p.pathname === "/v1/capabilities") return { status: 200, body: { ...r.body, mode: "opencode", mockMode: false } };
  if (p.pathname === "/v1/workers/v2") return { status: 200, body: { workers, cloud } };
  if (p.pathname === `/v1/epics/${M1_EPIC_ID}/timeline`) return { status: 200, body: { events: [...r.body.events, { id: "raw", type: "blocker", createdAt: M1_NOW, publication: "published", payload: { summary: RAW } }] } };
  return r;
};
const server = await startConsoleServer();
const browser = await chromium.launch();
const log = [];
for (const [size, width, height, mobile] of [["phone", 390, 844, true], ["unfolded", 686, 829, true], ["tablet", 768, 1024, true], ["laptop", 1024, 768, false], ["desktop", 1440, 900, false]]) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile });
  await ctx.addInitScript(() => { window.__SEOS__ = { apiUrl: location.origin, token: "x" }; });
  await ctx.route("**/v1/**", (route) => {
    const u = new URL(route.request().url());
    const r = answer({ method: route.request().method(), pathname: u.pathname, search: u.search });
    return route.fulfill({ status: r.status, contentType: "application/json", body: JSON.stringify(r.body) });
  });
  const page = await ctx.newPage();
  for (const [name, path] of [["status", "/"], ["epics", "/epics"], ["epic", `/epics/${M1_EPIC_ID}`], ["economics", "/economics"], ["context", "/context"], ["needs-you", "/needs-you"], ["runtime", "/runtime"], ["inbox", "/inbox"], ["plane", "/integrations/plane"], ["settings", "/settings"]]) {
    await page.goto(server.url + path);
    await page.getByRole("heading", { level: 1 }).waitFor();
    await page.waitForTimeout(900);
    const m = await page.evaluate(() => {
      const c = document.documentElement.clientWidth;
      const wide = [...document.querySelectorAll("main *")].filter((e) => e.getBoundingClientRect().right > c + 1).slice(0, 4).map((e) => `${e.tagName}.${e.className}:${Math.round(e.getBoundingClientRect().right)}`);
      return { doc: document.documentElement.scrollWidth, client: c, inner: innerWidth, wide };
    });
    log.push({ size, name, ...m });
    await page.screenshot({ path: `${out}${size}-${name}.jpg`, type: "jpeg", quality: 80 });
    if (name === "epic" || name === "settings") {
      await page.evaluate(() => scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
      await page.waitForTimeout(200);
      await page.screenshot({ path: `${out}${size}-${name}-end.jpg`, type: "jpeg", quality: 80 });
    }
    if (name === "status") {
      const b = page.locator(".worker-summary");
      if (await b.isVisible()) { await b.click(); await page.waitForTimeout(200); await page.screenshot({ path: `${out}${size}-strip-open.jpg`, type: "jpeg", quality: 80 }); }
    }
  }
  await ctx.close();
}
writeFileSync(`${out}log.json`, JSON.stringify(log, null, 1));
await browser.close(); await server.close(); process.exit(0);
