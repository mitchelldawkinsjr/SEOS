/** Needs you names the files a scope request waits on, and asks before a round without them. */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";
import { chromium } from "@playwright/test";
import { buildReviewFixture, installFixtureRoutes } from "../../src/ws2-review/fixture.mjs";
import { CONSOLE_ROOT, startConsoleServer } from "../../src/ws2-review/server.mjs";
import { browserMissing } from "../fixtures/browser.mjs";

const LINK = ".pnpm-store/v10/projects/0123456789abcdef0123456789abcdef";
const scope = (over = {}) => ({
  current: ["packages/widget/**"], asked: [LINK, ".gitignore"], earlier: [".gitignore"], alreadyAllowed: [], parkedBy: "review",
  heldBecause: `only the owner can add ${LINK}, .gitignore`, locks: [], ...over,
});
const row = (over = {}) => ({
  id: "ws:a", kind: "scope", epicId: "epic-m1", epicTitle: "M1 epic", workstreamId: "a", key: "A", title: "Widget checks",
  code: "scope_gap", summary: "F-001 remains open.", since: "2026-12-27T12:00:00.000Z", prRef: "https://github.com/o/r/pull/7", scope: scope(), ...over,
});

let vite, lib, server, browser;
before(async () => {
  vite = await createServer({ root: CONSOLE_ROOT, logLevel: "silent", server: { middlewareMode: true, watch: { ignored: () => true } }, appType: "custom" });
  lib = await vite.ssrLoadModule("/src/lib/scopeWarning.ts");
});
after(async () => {
  await browser?.close();
  await server?.close();
  await vite?.close();
});

const gap = (files) => Object.assign(new Error("needs files"), { body: { code: "scope_gap", files } });

test("the warning lists every file, and only a yes sends the action again", async () => {
  const sent = [];
  const action = async (choice) => {
    sent.push(choice);
    if (!choice.inScope) throw gap([LINK, ".gitignore"]);
  };
  let shown = "";
  assert.equal(await lib.withScopeWarning(action, (text) => ((shown = text), false)), false);
  assert.ok(shown.includes(LINK) && shown.includes(".gitignore"), shown);
  assert.deepEqual(sent, [{}], "Cancel sends nothing more");
  assert.equal(await lib.withScopeWarning(action, () => true), true);
  assert.deepEqual(sent.at(-1), { inScope: true });
});

test("other errors pass through without a question", async () => {
  const locked = Object.assign(new Error("scope locked"), { body: { code: "E03" } });
  await assert.rejects(lib.withScopeWarning(async () => { throw locked; }, () => assert.fail("must not ask")), locked);
});

async function openNeedsYou({ width, item, onPost }) {
  server ??= await startConsoleServer();
  browser ??= await chromium.launch();
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const base = buildReviewFixture();
  await installFixtureRoutes(context, {
    fixture: {
      resolveFixtureRequest(req) {
        if (req.pathname === "/v1/needs-you") return { status: 200, body: { items: [item], count: 1, asOf: "2026-12-28T16:00:00.000Z" } };
        return base.resolveFixtureRequest(req);
      },
    },
  });
  const page = await context.newPage();
  await page.route("**/v1/workstreams/a/**", async (route) => {
    const { status, json } = onPost(new URL(route.request().url()).pathname.split("/").pop(), route.request().postDataJSON());
    await route.fulfill({ status, json });
  });
  await page.goto(new URL("needs-you", server.url).href);
  await page.getByRole("heading", { name: "Widget checks" }).waitFor();
  return { page, close: () => context.close() };
}

test("the card shows the files, fits a phone, and leaving one out asks first", { skip: browserMissing }, async () => {
  for (const width of [1280, 390]) {
    const posts = [];
    const { page, close } = await openNeedsYou({
      width,
      item: row(),
      onPost: (action, body) => {
        posts.push([action, body]);
        return body.inScope ? { status: 200, json: { added: [LINK] } } : { status: 409, json: { error: "A needs files outside its scope", code: "scope_gap", files: [".gitignore"] } };
      },
    });
    const card = page.locator(".attn-list > li");
    await card.getByText("Needs your OK:").waitFor();
    assert.deepEqual((await card.locator("p", { hasText: "Needs your OK:" }).locator("code").allTextContents()), [LINK, ".gitignore"]);
    assert.match(await card.innerText(), /Asked for earlier and still not allowed:\s*\.gitignore/);
    const box = card.getByRole("textbox");
    assert.equal(await box.inputValue(), `${LINK}\n.gitignore`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `no sideways scroll at ${width}px (got ${overflow})`);

    await box.fill(LINK);
    const questions = [];
    page.on("dialog", (d) => (questions.push(d.message()), d.accept()));
    await card.getByRole("button", { name: "Add paths and resume" }).click();
    await card.getByText("Paths added and the stream is moving again.").waitFor();
    assert.equal(questions.length, 1);
    assert.match(questions[0], /\.gitignore/);
    assert.deepEqual(posts, [
      ["scope-decision", { actor: "owner", globs: [LINK] }],
      ["scope-decision", { actor: "owner", globs: [LINK], inScope: true }],
    ]);
    await close();
  }
});

test("a request with no file name says so and links the review", { skip: browserMissing }, async () => {
  const { page, close } = await openNeedsYou({
    width: 1280,
    item: row({ scope: scope({ asked: [], earlier: [], heldBecause: "no file name found in the request; read the review or the worker's note for what it needs" }) }),
    onPost: () => ({ status: 200, json: {} }),
  });
  const card = page.locator(".attn-list > li");
  await card.getByText("SEOS found no file name in this request.").waitFor();
  assert.equal(await card.getByRole("link", { name: "the latest review" }).getAttribute("href"), "https://github.com/o/r/pull/7");
  assert.equal(await card.getByRole("button", { name: "Allow fix round" }).count(), 1);
  await close();
});
