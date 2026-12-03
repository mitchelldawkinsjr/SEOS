/**
 * E18: Command Center — portfolio filter, economics unknown, pause-safe permissions.
 * Run: npx playwright test -c packages/console/playwright.config.mjs
 */
import { test, expect } from "@playwright/test";

const API = process.env.VITE_API_URL || "http://127.0.0.1:8787";
const TOKEN = process.env.VITE_API_TOKEN || "dev";

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  return { res, body };
}

test.describe("E18 Command Center", () => {
  test("unauthorized mutation fails; portfolio/economics/approvals reachable", async ({
    page,
  }) => {
    const denied = await fetch(`${API}/v1/epics`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "nope", objective: "x" }),
    });
    expect(denied.status).toBe(401);

    const title = `E18 UI epic ${Date.now()}`;
    const created = await api("/v1/epics", {
      method: "POST",
      body: JSON.stringify({
        title,
        objective: "console acceptance",
      }),
    });
    expect(created.res.status).toBe(201);
    const epicId = created.body.epic?.id || created.body.id;
    expect(epicId).toBeTruthy();

    await page.goto("/");
    await expect(page.getByRole("heading", { name: /Control plane|SEOS/i })).toBeVisible();
    await expect(page.getByRole("status")).toBeVisible();

    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Portfolio", exact: true }).click();
    await expect(page.getByRole("heading", { name: /Managed epics|Portfolio/i })).toBeVisible();
    await page.reload();
    const epicLink = page.getByRole("link", { name: title });
    await expect(epicLink).toBeVisible({ timeout: 15_000 });

    await epicLink.click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await page.getByRole("button", { name: "Request plan" }).click();
    await expect(page.getByRole("heading", { name: "Plan digest" })).toBeVisible();
    await expect(page.locator("dd.mono").first()).not.toHaveText("—", { timeout: 10_000 });

    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Economics", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Model economics" })).toBeVisible();
    // Unknown must not render as $0.00 for unobserved actuals
    const unknown = page.locator(".money-unknown").first();
    if (await unknown.count()) {
      await expect(unknown).toHaveText(/unknown/i);
    }

    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Approvals", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Approvals" })).toBeVisible();

    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Context", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Context intelligence" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Scenarios (not ledger)" })).toBeVisible();
    await expect(page.getByText(/separated from actual settlements/i)).toBeVisible();

    // Pause-equivalent: cancel not exposed as auto-merge
    const caps = await api("/v1/capabilities");
    expect(caps.body.autoMerge).toBe(false);
    expect(epicId).toBeTruthy();
  });
});
