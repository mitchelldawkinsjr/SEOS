/** Agent output: each edit as a GitHub-style diff, and the Changes tab with everything so far. */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "vite";
import { chromium } from "@playwright/test";
import { buildReviewFixture, installFixtureRoutes } from "../../src/ws2-review/fixture.mjs";
import { CONSOLE_ROOT, startConsoleServer } from "../../src/ws2-review/server.mjs";
import { browserMissing } from "../fixtures/browser.mjs";

const EDIT = `diff --git a/src/cart/total.ts b/src/cart/total.ts
index 1111111..2222222 100644
--- a/src/cart/total.ts
+++ b/src/cart/total.ts
@@ -12,7 +12,8 @@ export function cartTotal(lines: Line[], code?: string) {
   const subtotal = lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
   if (!lines.length) return 0;
 
-  return subtotal;
+  const discount = code ? discountFor(code, subtotal) : 0;
+  return Math.max(0, subtotal - discount);
 }
 
 export function formatTotal(cents: number) {`;
const ADDED = `diff --git a/src/cart/discount.ts b/src/cart/discount.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/cart/discount.ts
@@ -0,0 +1,6 @@
+const RATES: Record<string, number> = { SPRING10: 0.1, FRIENDS20: 0.2 };
+
+/** Cents taken off the subtotal; an unknown code takes off nothing. */
+export function discountFor(code: string, subtotal: number) {
+  return Math.round(subtotal * (RATES[code.toUpperCase()] ?? 0));
+}`;
const SECRET = `diff --git a/.env.local b/.env.local
\\ Hidden: this file can hold secrets, so its contents stay on the worker`;

let vite, lib, view, server, browser;
before(async () => {
  vite = await createServer({ root: CONSOLE_ROOT, logLevel: "silent", server: { middlewareMode: true, watch: { ignored: () => true } }, appType: "custom" });
  lib = await vite.ssrLoadModule("/src/lib/attachDiff.ts");
  view = await vite.ssrLoadModule("/src/components/LaunchChanges.tsx");
});
after(async () => {
  await browser?.close();
  await server?.close();
  await vite?.close();
});

const rows = (file) => file.rows.map((r) => [r.kind, r.oldNo, r.newNo, r.text]);

test("a diff keeps its line numbers, counts and file names", () => {
  const [part, ...rest] = lib.splitDiffs(`${EDIT}\n${ADDED}`);
  assert.equal(rest.length, 0);
  const [edit, added] = part.files;
  assert.deepEqual([edit.path, edit.status, edit.added, edit.removed], ["src/cart/total.ts", "modified", 2, 1]);
  assert.deepEqual(rows(edit)[4], ["del", 15, null, "  return subtotal;"]);
  assert.deepEqual(rows(edit)[6], ["add", null, 16, "  return Math.max(0, subtotal - discount);"]);
  assert.deepEqual(rows(edit)[7], ["ctx", 16, 17, "}"]);
  assert.deepEqual([added.path, added.status, added.added], ["src/cart/discount.ts", "added", 6]);
});

test("text around a diff stays text, and lines that only look like one do", () => {
  const parts = lib.splitDiffs(`command_execution · git diff\n${EDIT}\nAll done.\n- not a removal`);
  assert.deepEqual(parts.map((p) => p.type), ["text", "diff", "text"]);
  assert.equal(parts[2].text, "All done.\n- not a removal");
  const list = "Plan:\n- read the file\n- add a test\n+ maybe a doc\n--- \nend";
  assert.deepEqual(lib.splitDiffs(list), [{ type: "text", text: list }], "a list with + and - is not a diff");
  assert.deepEqual(lib.splitDiffs("@@ decorators @@"), [{ type: "text", text: "@@ decorators @@" }]);
});

test("removed lines that start with dashes, renames, odd names and plain diff -u all read right", () => {
  const sql = "diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,2 @@\n--- old comment\n+++ new comment\n select 1;";
  assert.deepEqual(rows(lib.splitDiffs(sql)[0].files[0]).slice(1).map((r) => r[0]), ["del", "add", "ctx"]);
  const moved = "diff --git a/old name.md b/new name.md\nsimilarity index 100%\nrename from old name.md\nrename to new name.md";
  const f = lib.splitDiffs(moved)[0].files[0];
  assert.deepEqual([f.oldPath, f.path, f.status, f.rows.length], ["old name.md", "new name.md", "renamed", 0]);
  assert.equal(lib.splitDiffs("diff --git a/my file.txt b/my file.txt\nBinary files a/my file.txt and b/my file.txt differ")[0].files[0].path, "my file.txt");
  const plain = "--- a.txt\t2026-01-01\n+++ a.txt\t2026-01-02\n@@ -1 +1 @@\n-a\n+b";
  assert.equal(lib.splitDiffs(plain)[0].files[0].path, "a.txt");
});

test("cut output still shows what arrived, and says what is missing", () => {
  const [part] = lib.splitDiffs("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,90 +1,90 @@\n-x\n+y\n\\ Cut: 88 more lines not shown\ndiff --git a/b b/b\n@@ -1 +1 @@\n-x\n+y\n\\ No newline at end of file\n\\ Cut: 3 more files not shown");
  assert.equal(part.files[0].rows.at(-1).text, "88 more lines not shown");
  assert.equal(part.files[1].rows.at(-1).text, "No newline at end of file");
  assert.equal(part.note, "3 more files not shown");
  // Older output was cut at 2,000 characters, in the middle of a hunk.
  const old = lib.splitDiffs(`${EDIT.slice(0, 380)}…`);
  assert.equal(old.length, 1);
  assert.ok(old[0].files[0].rows.length > 2);
  assert.match(lib.splitDiffs(SECRET)[0].files[0].rows[0].text, /^This file can hold secrets/);
});

test("the Changes tab says why there is no diff", () => {
  const none = { base: "main", files: [], moreFiles: 0, totals: { files: 0, added: 0, removed: 0 } };
  const say = (over) => view.noChangesText({ state: "claimed", source: "worker", changes: null, ...over });
  assert.match(say({ source: "cloud" }), /cloud agent/);
  assert.match(say({ source: "reviewer" }), /changes no files/);
  assert.equal(say({ changes: none }), "No files changed yet.");
  assert.equal(say({ changes: none, state: "done" }), "This session changed no files.");
  assert.match(say({}), /update it to see changes here/);
  assert.match(say({ state: "done" }), /before workers sent their changes/);
  assert.equal(say({ changes: { ...none, files: [{}] } }), null);
});

const at = (s) => new Date(Date.now() - s * 1000).toISOString();
const EVENTS = [
  { seq: 1, at: at(90), kind: "status", text: "start · implementer · Sonnet 5.5" },
  { seq: 2, at: at(80), kind: "out.full", text: "The total ignores the code, so I'll add a discount step." },
  { seq: 3, at: at(70), kind: "out.full", text: "Write · src/cart/discount.ts" },
  { seq: 4, at: at(69), kind: "diff", text: ADDED },
  { seq: 5, at: at(50), kind: "out.full", text: "Edit · src/cart/total.ts" },
  { seq: 6, at: at(49), kind: "diff", text: EDIT },
  { seq: 7, at: at(20), kind: "out.full", text: "Bash · npm test\n# pass 18\n- list item\n+ another" },
];
const file = (path, status, added, removed, patch) => ({ path, oldPath: null, status, added, removed, patch });
const CHANGES = {
  launchId: "launch-m1-live", state: "claimed", source: "worker", rev: 4, at: at(49),
  changes: {
    base: "main", baseSha: "a4da4430", moreFiles: 0, totals: { files: 3, added: 11, removed: 1 },
    files: [file(".env.local", "added", 3, 0, SECRET), file("src/cart/discount.ts", "added", 6, 0, ADDED), file("src/cart/total.ts", "modified", 2, 1, EDIT)],
  },
};

/** The session window of stream A, as a click on the execution map opens it. */
async function openSession({ width, height, changes = CHANGES }) {
  server ??= await startConsoleServer();
  browser ??= await chromium.launch();
  const context = await browser.newContext({ viewport: { width, height } });
  const base = buildReviewFixture();
  await installFixtureRoutes(context, {
    fixture: {
      resolveFixtureRequest(req) {
        if (req.pathname === "/v1/remote-launches/launch-m1-live/changes") return { status: 200, body: changes };
        if (req.pathname === "/v1/remote-launches/launch-m1-live/events") {
          const { rev, at: when, changes: c } = changes;
          return { status: 200, body: { launchId: "launch-m1-live", lastSeq: 7, events: EVENTS.filter((e) => e.seq > Number(new URLSearchParams(req.search).get("after") || 0)), changes: c ? { rev, at: when, ...c.totals } : null } };
        }
        return base.resolveFixtureRequest(req);
      },
    },
  });
  const page = await context.newPage();
  await page.goto(`${server.url}/epics/epic-m1`);
  await page.locator('[aria-label="Open session for A"]').click();
  await page.locator(".diff-file").first().waitFor();
  return { page, close: () => context.close() };
}

/** Contrast, names and roles in the session window, by the axe build the page review uses. */
async function accessibility(page) {
  await page.addScriptTag({ path: join(CONSOLE_ROOT, "src/ws2-review/vendor/axe.min.js") });
  const found = await page.evaluate(() => window.axe.run(".attach-lightbox-panel"));
  return found.violations.map((v) => `${v.id}: ${v.nodes[0].target.join(" ")}`);
}

for (const [name, width, height] of [["desktop", 1280, 900], ["phone", 390, 844]]) {
  test(`${name}: both views show the diffs without sideways scrolling`, { skip: browserMissing }, async () => {
    const { page, close } = await openSession({ width, height });
    try {
      const shot = async (view) => {
        if (!process.env.SEOS_SHOTS_DIR) return;
        mkdirSync(process.env.SEOS_SHOTS_DIR, { recursive: true });
        await page.locator(".attach-lightbox-panel").screenshot({ path: join(process.env.SEOS_SHOTS_DIR, `${name}-${view}.png`) });
      };
      const wide = () => page.evaluate(() => [document.documentElement, ...document.querySelectorAll(".attach-lightbox-panel, .attach-stream, .diff-file")].filter((el) => el.scrollWidth > el.clientWidth + 1).length);
      const output = page.getByRole("log", { name: "Session output" });
      assert.equal(await output.locator(".diff-file").count(), 2, "one block per edit, and none for the list in the test output");
      assert.match(await output.innerText(), /- list item\s+\+ another/);
      assert.equal(await wide(), 0);
      assert.deepEqual(await accessibility(page), []);
      await shot("edits");

      await page.getByRole("tab", { name: "Changes (3)" }).click();
      const panel = page.getByRole("tabpanel", { name: "Changes" });
      await panel.getByText("3 files changed compared with main").waitFor();
      assert.deepEqual(await panel.locator(".diff-path").allInnerTexts(), [".env.local", "src/cart/discount.ts", "src/cart/total.ts"]);
      const removed = panel.locator(".diff-row.diff-del");
      assert.deepEqual(await removed.locator("span").allInnerTexts(), ["15", "", "−", "  return subtotal;"]);
      assert.equal(await wide(), 0);
      const look = await panel.locator(".diff-file").last().evaluate((el) => {
        const bg = (sel) => getComputedStyle(el.querySelector(sel)).backgroundColor;
        return {
          columns: new Set([...el.querySelectorAll(".diff-code")].map((c) => Math.round(c.getBoundingClientRect().left))).size,
          backgrounds: new Set([bg(".diff-add"), bg(".diff-del"), bg(".diff-ctx"), bg(".diff-hunk")]).size,
          inPanel: el.getBoundingClientRect().right <= el.closest(".attach-lightbox-panel").getBoundingClientRect().right,
        };
      });
      assert.deepEqual(look, { columns: 1, backgrounds: 4, inPanel: true }, "code lines up, and each kind of line has its own colour");
      assert.deepEqual(await accessibility(page), []);
      await shot("changes");
      await page.getByRole("tab", { name: "Output" }).click();
      await output.waitFor();
    } finally {
      await close();
    }
  });
}

test("a cloud session links to GitHub in place of a diff", { skip: browserMissing }, async () => {
  const { page, close } = await openSession({
    width: 1280, height: 900,
    changes: { ...CHANGES, source: "cloud", changes: null, link: { kind: "pull_request", url: "https://github.com/acme/shop/pull/12/files" } },
  });
  try {
    await page.getByRole("tab", { name: "Changes" }).click();
    assert.equal(await page.getByRole("link", { name: "Open the pull request's diff" }).getAttribute("href"), "https://github.com/acme/shop/pull/12/files");
  } finally {
    await close();
  }
});
