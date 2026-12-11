/**
 * Plane integration page smoke: reachable from the nav, shows connection state, never asks for a key.
 * Run with a control plane on VITE_API_URL: npx playwright test -c packages/console/playwright.config.mjs plane
 */
import { test, expect } from "@playwright/test";

test("Plane integration page renders connection state without a key field", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Plane", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Plane", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Connection" })).toBeVisible();
  await expect(page.getByText(/Not configured|API key set on the server/)).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
});
