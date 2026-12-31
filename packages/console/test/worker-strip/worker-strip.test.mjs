/** The worker strip: what it says about attached workers and cloud agents, and its one-line form at every size. */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";
import { chromium } from "@playwright/test";
import { buildReviewFixture, installFixtureRoutes } from "../../src/ws2-review/fixture.mjs";
import { CONSOLE_ROOT, startConsoleServer } from "../../src/ws2-review/server.mjs";
import { browserMissing } from "../fixtures/browser.mjs";

const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const mac = (n, over = {}) => ({ id: `mac-pro-${n}`, busy: false, healthy: true, lastSeenAt: at(0), meta: { hostname: `Mitchells-MacBook-Pro-${n}` }, claudeLogin: null, cloud: false, work: null, ...over });
const MACS = [
  mac(1, { busy: true, work: { kind: "workstream", key: "A", title: "Page screenshots", epicId: "epic-m1" } }),
  mac(2),
  mac(3, { healthy: false, lastSeenAt: at(600) }),
  mac(4, { claudeLogin: { needed: true } }),
  mac(5),
];
const CLOUD = {
  id: "cloud-claude-code-s1", busy: true, healthy: true, lastSeenAt: at(8), meta: {}, claudeLogin: null, cloud: true, agent: "claude-code", status: "working",
  work: { kind: "workstream", key: "B", title: "Restore button for cancelled streams", fixRound: true, epicId: "epic-m1" },
};
const NONE = { working: 0, waiting: 0, last: null };

let vite, lib, server, browser;
before(async () => {
  vite = await createServer({ root: CONSOLE_ROOT, logLevel: "silent", server: { middlewareMode: true, watch: { ignored: () => true } }, appType: "custom" });
  lib = await vite.ssrLoadModule("/src/lib/workerStrip.ts");
});
after(async () => {
  await browser?.close();
  await server?.close();
  await vite?.close();
});

async function openConsole({ width, height, workers, cloud, touch = false }) {
  server ??= await startConsoleServer();
  browser ??= await chromium.launch();
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch });
  const base = buildReviewFixture();
  await installFixtureRoutes(context, {
    fixture: {
      resolveFixtureRequest(req) {
        const res = base.resolveFixtureRequest(req);
        // The strip is hidden in mock mode, so this fixture reads as a live control plane.
        if (req.pathname === "/v1/capabilities") return { status: 200, body: { ...res.body, mode: "opencode", mockMode: false } };
        if (req.pathname === "/v1/workers/v2") return { status: 200, body: { workers, cloud } };
        if (req.pathname === "/v1/agents") return { status: 200, body: { agents: [], cloud } };
        return res;
      },
    },
  });
  const page = await context.newPage();
  await page.goto(server.url);
  const strip = page.getByRole("region", { name: "Worker health" });
  await strip.waitFor();
  return { page, strip, close: () => context.close() };
}

test("the summary counts attached workers, the urgent ones first, and leaves cloud agents to their own words", () => {
  assert.equal(lib.attachedSummary([...MACS, CLOUD]), "1 needs login · 1 busy · 3 idle · 1 offline");
  assert.equal(lib.attachedSummary([CLOUD]), "No workers");
  assert.equal(lib.stripTone(MACS), "danger");
  assert.equal(lib.stripTone([MACS[2]]), "warn");
  assert.equal(lib.stripTone([MACS[1], CLOUD]), "ok");
});

test("cloud wording covers working, waiting, none now and none ever", () => {
  const now = Date.now();
  const last = { agent: "codex", lastSeenAt: at(11 * 60) };
  assert.equal(lib.cloudSentence({ working: 2, waiting: 1, last }, now), "2 cloud agents working");
  assert.equal(lib.cloudSentence({ working: 0, waiting: 1, last }, now), "1 cloud agent waiting for work");
  assert.equal(lib.cloudSentence({ working: 0, waiting: 0, last }, now), "No cloud agents working · last was Codex, 11h ago");
  assert.equal(lib.cloudSentence(NONE, now), "No cloud agents working");
  assert.equal(lib.cloudSentence(undefined, now), "No cloud agents working", "an older control plane sends no summary");
  assert.deepEqual(["claude-code", "codex", "chatgpt", "cursor", "other"].map(lib.cloudAgentName), ["Claude Code", "Codex", "ChatGPT", "Cursor", "Cloud agent"]);
  assert.equal(lib.workText(CLOUD), "B: Restore button for cancelled streams (fix round)");
  assert.equal(lib.workerStatus({ ...CLOUD, status: "quiet" }), "no word");
});

for (const [name, width, height] of [["phone", 390, 844], ["tablet", 768, 1024], ["desktop", 1440, 900]]) {
  test(`on a ${name} the strip is one line until it is opened`, { skip: browserMissing }, async () => {
    const { page, strip, close } = await openConsole({ width, height, workers: [...MACS, CLOUD], cloud: { ...NONE, working: 1 } });
    try {
      const summary = strip.getByRole("button", { name: /1 needs login/ });
      assert.match(await summary.innerText(), /1 cloud working/);
      assert.equal(await strip.getByText("Claude Code").isVisible(), false);
      assert.ok((await strip.boundingBox()).height <= 40, "closed strip is one line");

      await summary.click();
      assert.equal(await summary.getAttribute("aria-expanded"), "true");
      const link = strip.getByRole("link", { name: /B: Restore button/ });
      assert.equal(await link.getAttribute("href"), "/epics/epic-m1");
      assert.equal(await strip.getByRole("button", { name: "Claude login needed" }).isVisible(), true);
      assert.equal(await strip.getByText("Mitchells-MacBook-Pro-5").isVisible(), true);
      assert.ok((await strip.boundingBox()).height <= height / 2 + 40, "open strip leaves the page visible");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

      // From the keyboard: Enter closes it, Space opens it again.
      await summary.focus();
      await page.keyboard.press("Enter");
      assert.equal(await link.isVisible(), false);
      await page.keyboard.press("Space");
      assert.equal(await link.isVisible(), true);
    } finally {
      await close();
    }
  });
}

test("the open strip says in words that no cloud agent is working, and a tap opens it", { skip: browserMissing }, async () => {
  const { page, strip, close } = await openConsole({ width: 390, height: 844, touch: true, workers: MACS, cloud: { ...NONE, last: { agent: "claude-code", lastSeenAt: at(660) } } });
  try {
    const words = "No cloud agents working · last was Claude Code, 11h ago";
    assert.equal(await strip.getByText(words).isVisible(), false);
    await strip.getByRole("button", { name: /1 busy/ }).tap();
    assert.equal(await strip.getByText(words).isVisible(), true);
    assert.equal(await page.getByText(`${words}.`, { exact: true }).isVisible(), true, "the Status page says it too");
  } finally {
    await close();
  }
});
