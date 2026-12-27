import { expect } from "@playwright/test";

export function watchPanelErrors(page) {
  const consoleErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => consoleErrors.push(String(err)));

  return consoleErrors;
}

export async function checkPanel(page, consoleErrors) {
  // Nothing should push the page sideways on a phone.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, "page scrolls sideways").toBeLessThanOrEqual(1);

  // Raw values that should have been formatted for a reader.
  const body = await page.locator("main").innerText();
  expect(body, "shows undefined/null/NaN").not.toMatch(/\b(undefined|NaN)\b|\bnull\b(?!\))/);
  expect(body, "shows a raw ISO timestamp").not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  expect(body, "shows [object Object]").not.toContain("[object Object]");

  // Every button needs a readable name.
  const unnamedButtons = await page
    .locator("main button")
    .evaluateAll((els) => els.filter((b) => !(b.innerText.trim() || b.getAttribute("aria-label"))).length);
  expect(unnamedButtons, "buttons with no name").toBe(0);

  expect(consoleErrors, "console errors").toEqual([]);
}
