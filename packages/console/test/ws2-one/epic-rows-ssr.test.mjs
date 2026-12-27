import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildEpicRows } from "../../src/ws2-one/epic-rows.js";

async function loadComponent(t) {
  const { build } = await import("esbuild");
  const dir = mkdtempSync(join(tmpdir(), "seos-ws2-one-ssr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outfile = join(dir, "component.cjs");
  const componentPath = fileURLToPath(new URL("../../src/ws2-one/EpicRows.tsx", import.meta.url));
  await build({
    stdin: {
      contents: `
        import React from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import { MemoryRouter } from "react-router-dom";
        import { EpicRowsTable } from ${JSON.stringify(componentPath)};

        export function render(rows) {
          return renderToStaticMarkup(
            React.createElement(
              MemoryRouter,
              { initialEntries: ["/epics"] },
              React.createElement(EpicRowsTable, { rows }),
            ),
          );
        }
      `,
      resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
      loader: "jsx",
    },
    outfile,
    bundle: true,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    logLevel: "silent",
    define: { "process.env.NODE_ENV": '"test"' },
    plugins: [
      {
        name: "ignore-css",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /\.css$/ }, () => ({ path: "css", namespace: "noop" }));
          pluginBuild.onLoad({ filter: /.*/, namespace: "noop" }, () => ({ contents: "", loader: "js" }));
        },
      },
    ],
  });
  return createRequire(import.meta.url)(outfile);
}

test("WS2 one row: SSR table renders one row per epic with repo, milestone, counts, attention and workspace link", async (t) => {
  const loaded = await loadComponent(t);
  const rows = buildEpicRows({
    epics: [
      { id: "epic-alpha", title: "Epic Alpha", repo: "fixture/alpha", state: "active" },
      { id: "epic-beta", title: "Epic Beta", repo: "fixture/beta", state: "awaiting_approval" },
    ],
    workstreams: [
      { id: "ws-1", epicId: "epic-alpha", state: "waiting_human" },
      { id: "ws-2", epicId: "epic-alpha", state: "blocked_dependency" },
      { id: "ws-3", epicId: "epic-alpha", state: "blocked_dependency" },
      { id: "ws-4", epicId: "epic-beta", state: "awaiting_approval" },
    ],
    needsYou: {
      items: [
        {
          id: "ws:ws-1",
          kind: "paused",
          epicId: "epic-alpha",
          summary: "Owner must confirm release",
        },
        { id: "plan:epic-beta", kind: "plan", epicId: "epic-beta" },
      ],
    },
    milestonesByEpic: {
      "epic-alpha": [{ id: "M1", title: "Release", status: "running" }],
      "epic-beta": [{ id: "M2", title: "Release", status: "draft" }],
    },
  });

  const html = loaded.render(rows);

  assert.doesNotMatch(html, /portfolio/i);
  assert.equal((html.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0].match(/<tr/g) || []).length, 2);

  assert.match(html, /<a[^>]*href="\/epics\/epic-alpha"[^>]*>Epic Alpha<\/a>/);
  assert.match(html, /<a[^>]*href="\/epics\/epic-beta"[^>]*>Epic Beta<\/a>/);
  assert.match(html, />fixture\/alpha</);
  assert.match(html, />fixture\/beta</);
  assert.match(html, /M1 — Release/);
  assert.match(html, /M2 — Release/);
  assert.match(loaded.render(buildEpicRows({
    epics: [{ id: "alpha" }],
    milestonesByEpic: { alpha: null },
  })), /Unavailable/);
  assert.match(html, /waiting_human: 1/);
  assert.match(html, /blocked_dependency: 2/);
  assert.match(html, /awaiting_approval: 1/);
  assert.match(html, /paused/);
  assert.match(html, /Owner must confirm release/);
  assert.match(html, /plan approval/);
});
