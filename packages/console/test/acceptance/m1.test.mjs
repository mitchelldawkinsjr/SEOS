import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { browserMissing } from "../fixtures/browser.mjs";

const epicId = "epic-m1";
const streamId = "ws-cancelled-target";
const reason = "Cancelled by mistake";

test("AC-001: Restore on the cancelled stream sends its reason and makes it resumable", { skip: browserMissing }, async (t) => {
  const { createServer } = await import("vite");
  const { chromium, expect } = await import("@playwright/test");
  // Other test servers run at the same time: keep off 5174 (the Playwright review reuses whatever
  // listens there) and off their shared Vite cache, whose rebuild reloads the page mid-test.
  const cacheDir = mkdtempSync(join(tmpdir(), "seos-m1-vite-"));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    cacheDir,
    server: { host: "127.0.0.1", port: 5290, watch: { ignored: () => true } },
    optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-dev-runtime", "react-router-dom"] },
  });
  t.after(() => server.close());
  await server.listen();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const streams = [
    { id: streamId, title: "Cancelled target", state: "cancelled" },
    ...["ready", "running", "waiting_human", "completed", "merged", "leased", "validating", "review"].map((state) => ({
      id: `ws-${state}`, title: `Other ${state}`, state,
    })),
  ].map((stream, index) => ({ ...stream, epicId, key: String(index + 1), role: "implementer", scopeGlobs: [] }));
  const mutations = [];
  await page.addInitScript(() => {
    window.__SEOS__ = { apiUrl: window.location.origin, token: "m1-owner-token" };
  });
  await page.route("**/v1/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    let json;
    if (req.method() !== "GET") {
      const mutation = { method: req.method(), path, body: req.postDataJSON(), authorization: req.headers().authorization };
      mutations.push(mutation);
      if (mutation.method !== "POST" || path !== `/v1/workstreams/${streamId}/restore` ||
          mutation.body?.actor !== "owner" || mutation.body?.reason !== reason ||
          mutation.authorization !== "Bearer m1-owner-token") {
        return route.fulfill({ status: 400, json: { message: "Unexpected mutation" } });
      }
      streams[0].state = "waiting_human";
      json = { workstream: streams[0] };
    } else {
      const responses = {
        [`/v1/epics/${epicId}`]: { epic: { id: epicId, title: "M1 epic", state: "running" } },
        [`/v1/epics/${epicId}/timeline`]: { events: [] },
        [`/v1/epics/${epicId}/milestones`]: { milestones: [], draft: null },
        "/v1/workstreams": { workstreams: streams },
        "/v1/scheduler/status": { enabled: false },
        "/v1/scope-locks": { locks: [] },
        "/v1/needs-you": { items: [] },
        "/v1/capabilities": {},
      };
      json = responses[path];
      if (!json) return route.fulfill({ status: 404, json: { message: "Unknown route" } });
    }
    await route.fulfill({ json });
  });
  await page.goto(`${server.resolvedUrls.local[0]}epics/${epicId}`);
  const row = page.getByRole("row").filter({ hasText: "Cancelled target" });
  await expect(row.getByText("cancelled", { exact: true })).toBeVisible();
  const restore = row.getByRole("button", { name: "Restore", exact: true });
  await expect(restore).toBeVisible();
  for (const stream of streams.slice(1)) {
    const other = page.getByRole("row").filter({ hasText: stream.title });
    await expect(other).toBeVisible();
    await expect(other.getByRole("button", { name: "Restore", exact: true })).toHaveCount(0);
  }
  assert.deepEqual(mutations, []);
  // Enter an explicit reason via the Restore prompt, as an owner would.
  page.on("dialog", (dialog) => dialog.accept(reason));
  await restore.click();
  await expect(row.getByText("waiting_human", { exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  await expect(restore).toHaveCount(0);
  assert.deepEqual(mutations, [{
    method: "POST", path: `/v1/workstreams/${streamId}/restore`,
    body: { actor: "owner", reason }, authorization: "Bearer m1-owner-token",
  }]);
});
