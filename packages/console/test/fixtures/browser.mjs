/**
 * Browser tests need Playwright's Chromium, which `npm install` does not download. On a Mac
 * worker or a cloud agent without it they skip with the reason below, so a missing browser
 * never reads as a defect in the change. GitHub Actions installs it and never skips, so CI
 * stays the place where these tests must pass. Any other launch error still fails the tests.
 */
import { chromium } from "@playwright/test";

export const BROWSER_MISSING_REASON =
  "Playwright's Chromium is not installed here (run: npx playwright install chromium); GitHub CI runs this test";

/** false when browser tests must run, or the reason to skip them. */
export async function browserSkipReason({ launch = () => chromium.launch(), env = process.env } = {}) {
  if (env.GITHUB_ACTIONS === "true") return false;
  try {
    const browser = await launch();
    await browser.close();
    return false;
  } catch (error) {
    return /Executable doesn't exist/.test(String(error?.message)) ? BROWSER_MISSING_REASON : false;
  }
}

/** Pass as `{ skip: browserMissing }` to every test that opens a browser. */
export const browserMissing = await browserSkipReason();
