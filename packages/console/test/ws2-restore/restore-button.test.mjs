import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

async function loadRestoreButton(t) {
  const { createServer } = await import("vite");
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    appType: "custom",
    logLevel: "silent",
    server: { middlewareMode: true, watch: { ignored: () => true } },
  });
  t.after(() => server.close());
  const mod = await server.ssrLoadModule("/src/ws2-restore/RestoreButton.tsx");
  return mod.RestoreButton;
}

test("WS2 console: RestoreButton renders Restore only for a cancelled stream", async (t) => {
  const RestoreButton = await loadRestoreButton(t);
  const cancelled = renderToStaticMarkup(
    createElement(RestoreButton, {
      workstream: { id: "ws-cancelled-target", title: "Cancelled target", status: "cancelled" },
    })
  );
  assert.match(cancelled, /<button[^>]*type="button"[^>]*>Restore<\/button>/);
  assert.match(cancelled, /type="button"/);

  for (const status of [
    "ready",
    "running",
    "waiting_human",
    "completed",
    "merged",
    "leased",
    "validating",
    "review",
  ]) {
    const html = renderToStaticMarkup(
      createElement(RestoreButton, {
        workstream: { id: `ws-${status}`, title: `Other ${status}`, status },
      })
    );
    assert.equal(html, "", `${status} must not render Restore`);
  }
});
