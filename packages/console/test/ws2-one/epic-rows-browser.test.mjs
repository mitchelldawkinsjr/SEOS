import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { startControlPlane } from "../helpers/control-plane.mjs";
import { seedEpicRows } from "../helpers/builders.mjs";
import { browserMissing } from "../fixtures/browser.mjs";

async function bundleHarness(t) {
  const outDir = mkdtempSync(join(tmpdir(), "seos-ws2-one-harness-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const result = await build({
    entryPoints: [fileURLToPath(new URL("./harness.tsx", import.meta.url))],
    bundle: true,
    write: false,
    outdir: outDir,
    format: "esm",
    platform: "browser",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  const files = new Map();
  for (const file of result.outputFiles) {
    const name = file.path.split(/[\\/]/).pop();
    files.set(`/${name}`, {
      body: file.contents,
      type: name.endsWith(".css") ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8",
    });
  }
  return files;
}

test("AC-001 WS2 one row: Epics rows work at desktop and phone width against a live control plane", { skip: browserMissing }, async (t) => {
  const { chromium, expect } = await import("@playwright/test");
  const control = await startControlPlane({ env: { SEOS_V2_ENABLED: "1" } });
  t.after(() => control.stop());
  const fixtures = await seedEpicRows(control);

  const files = await bundleHarness(t);
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>WS2 one-row harness</title>
    <link rel="stylesheet" href="/harness.css" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/harness.js"></script>
  </body>
</html>`;
  const server = createServer((req, res) => {
    if (req.url === "/" || req.url === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    const asset = files.get(req.url || "");
    if (!asset) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": asset.type });
    res.end(asset.body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  // Runs before the browser closes. Chromium can hold a spare connection that never sent a request, and
  // close() waits for that one forever, so drop open connections too.
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  const base = `http://127.0.0.1:${server.address().port}/`;

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.addInitScript(
    ({ apiUrl, token }) => {
      window.__SEOS__ = { apiUrl, token };
    },
    { apiUrl: control.baseUrl, token: control.token },
  );

  await page.goto(base);
  await expect(page.getByRole("heading", { name: "Epics", exact: true, level: 1 })).toBeVisible();

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const table = page.getByRole("table");
    await expect(table.getByRole("row").filter({ has: page.getByRole("cell") })).toHaveCount(fixtures.length);

    for (const fixture of fixtures) {
      const row = table.getByRole("row").filter({
        has: page.getByRole("link", { name: fixture.title, exact: true }),
      });
      await expect(row).toHaveCount(1);
      const link = row.getByRole("link", { name: fixture.title, exact: true });
      await expect(link).toHaveAttribute("href", `/epics/${fixture.id}`);
      await expect(link).toBeVisible();
      await expect(row.getByText(fixture.repo, { exact: true })).toBeVisible();
      await expect(row).toContainText(new RegExp(`\\b${fixture.milestone}\\b`));
      for (const [state, count] of Object.entries(fixture.counts)) {
        const label = state.replaceAll("_", "[ _-]");
        await expect(row).toContainText(
          new RegExp(`(?:${label}\\s*:?\\s*${count}\\b|\\b${count}\\s*${label})`, "i"),
        );
      }
      await expect(row).toContainText(fixture.ownerAttention);
      await link.scrollIntoViewIfNeeded();
      await expect(link).toBeInViewport();
    }

    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      `Epics rows must not overflow the ${width}px viewport`,
    );
    assert.ok(
      await table.evaluate((element) => element.scrollWidth <= element.clientWidth),
      `Epics table must wrap cells at ${width}px instead of scrolling sideways`,
    );
  }
});
