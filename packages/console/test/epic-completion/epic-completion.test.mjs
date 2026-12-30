/** Mark an epic completed and undo it in Command Center, against a real control plane. */
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startControlPlane } from "../helpers/control-plane.mjs";
import { seedEpicRows } from "../helpers/builders.mjs";
import { browserMissing } from "../fixtures/browser.mjs";

test("an epic with open streams is completed after they are shown, leaves the open list, and can be reopened", { skip: browserMissing }, async (t) => {
  const { createServer } = await import("vite");
  const { chromium, expect } = await import("@playwright/test");
  const control = await startControlPlane({ env: { SEOS_V2_ENABLED: "1" } });
  t.after(() => control.stop());
  const [running, planned] = await seedEpicRows(control);
  const streams = async () => (await control.request(`/v1/workstreams?epicId=${running.id}`)).body.workstreams;
  const open = await streams();
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    server: { host: "127.0.0.1", port: 0, watch: { ignored: () => true } },
  });
  t.after(() => server.close());
  await server.listen();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(({ apiUrl, token }) => {
    window.__SEOS__ = { apiUrl, token };
  }, { apiUrl: control.baseUrl, token: control.token });
  const base = server.resolvedUrls.local[0];

  await page.goto(`${base}epics/${running.id}`);
  await page.getByRole("button", { name: "Mark completed", exact: true }).click();
  const ask = page.getByRole("region", { name: "Mark this epic completed?" });
  for (const w of open) {
    await expect(ask.getByRole("listitem").filter({ hasText: w.title })).toHaveCount(1);
  }
  await expect(ask).toContainText("Not done: M1");
  const box = await ask.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);

  // Looking changes nothing.
  await ask.getByRole("button", { name: "Keep it open" }).click();
  await expect(ask).toHaveCount(0);
  expect((await control.request(`/v1/epics/${running.id}`)).body.epic.state).toBe("active");

  await page.getByRole("button", { name: "Mark completed", exact: true }).click();
  await ask.getByRole("button", { name: /^Complete and cancel \d+ streams?$/ }).click();
  const done = page.getByRole("region", { name: "Epic completed" });
  await expect(done).toContainText("Marked completed");
  await expect(page.getByRole("button", { name: "Approve plan" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Restore", exact: true })).toHaveCount(0);
  expect((await streams()).every((w) => w.state === "cancelled")).toBe(true);

  // The Epics page opens on what is still going; the completed epic has its own filter.
  await page.goto(`${base}epics`);
  await expect(page.getByRole("link", { name: planned.title, exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: running.title, exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "status: completed (1)" }).click();
  await page.getByRole("link", { name: running.title, exact: true }).click();

  await done.getByRole("button", { name: "Reopen epic" }).click();
  await expect(done).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Mark completed", exact: true })).toBeVisible();
  expect((await control.request(`/v1/epics/${running.id}`)).body.epic.state).toBe("active");
  // Everything is back and nothing is running or ready to run.
  expect((await streams()).every((w) => ["waiting_human", "blocked_dependency"].includes(w.state))).toBe(true);

  // A draft was never built, so it is closed instead, and has its own filter.
  const draft = await control.createEpic({ title: "Superseded draft", repoFullName: "fixture/gamma", objective: "### M1 — Later\n- [ ] One\n" });
  await page.goto(`${base}epics/${draft.id}`);
  await page.getByRole("button", { name: "Close draft", exact: true }).click();
  const askClose = page.getByRole("region", { name: "Close this epic without building it?" });
  await expect(askClose).toContainText("It has no work streams.");
  await askClose.getByRole("button", { name: "Close draft", exact: true }).click();
  await expect(page.getByRole("region", { name: "Epic closed" })).toContainText("Closed before it started");
  await expect(page.getByRole("button", { name: "Plan M1" })).toHaveCount(0);
  await page.goto(`${base}epics`);
  await expect(page.getByRole("link", { name: planned.title, exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: draft.title, exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "status: closed (1)" }).click();
  await expect(page.getByRole("link", { name: draft.title, exact: true })).toBeVisible();
});
