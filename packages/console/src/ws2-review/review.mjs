/**
 * Runtime + epic workspace review orchestration.
 *
 * Loads each page at desktop (1440x900) and phone (390x844), waits for the
 * fixture-backed panels to settle, takes a page snapshot, runs the pure
 * checklist evaluator, runs axe-core, and merges both into one deterministic
 * report. Works with any caller-supplied Playwright browser and base URL, so
 * the wiring stream can share the console server/screenshots with WS1.
 */
import { REVIEW_PAGES, REVIEW_VIEWPORTS, reviewRoutes } from "./constants.mjs";
import { evaluateSnapshot } from "./checks.mjs";
import { axeViolationsToFindings, runAxe } from "./axe.mjs";
import { buildReviewFixture, installFixtureRoutes } from "./fixture.mjs";
import { collectSnapshotInPage } from "./snapshot.mjs";
import { dirname, relative } from "node:path";
import { buildReviewReport, writeReviewReport } from "./report.mjs";

export async function waitForPageSettled(page, { timeout = 20_000, pageName, fixture } = {}) {
  const claimed = fixture?.launches?.find((launch) => launch.state === "claimed");
  const lines = pageName === "runtime" && claimed
    ? fixture.responses[`/v1/remote-launches/${claimed.id}/events`].events.map((event) => event.text)
    : [];
  const labels = pageName === "epic-workspace"
    ? [fixture.epic.title, ...fixture.workstreams.map((stream) => stream.title)]
    : pageName === "runtime"
      ? fixture.launches.map((launch) => launch.id.slice(0, 18))
      : [];
  await page.waitForSelector("main h1", { timeout });
  await page.waitForFunction(
    ({ labels, lines }) => {
      const body = document.body.innerText;
      if (!labels.every((label) => body.includes(label))) return false;
      const transcript = document.querySelector(".attach-stream")?.innerText;
      if (!lines.every((line) => transcript?.includes(line))) return false;
      const loadingCopy = "Fetching control-plane state";
      if (document.body.innerText.includes(loadingCopy)) return false;
      const titles = [...document.querySelectorAll(".state-title")];
      if (titles.some((el) => /^(Loading|Fetching)$/i.test(el.textContent.trim()))) return false;
      const style = getComputedStyle(document.body);
      const font = style.fontFamily || "";
      if (!font.includes("Commissioner") && !font.includes("Segoe UI") && !font.includes("sans-serif")) {
        return false;
      }
      const color = style.color || "";
      return color !== "" && color !== "rgb(0, 0, 0)" && color !== "rgba(0, 0, 0, 0)";
    },
    { labels, lines },
    { timeout },
  );
  // Let CSS enter animations finish.
  await page.evaluate(async () => {
    if (typeof document.getAnimations !== "function") return;
    const animations = document.getAnimations().filter((animation) => animation.playState !== "finished");
    await Promise.all(animations.map((animation) => animation.finished.catch(() => {})));
  });
}

/**
 * Review one already-loaded page and return `{ findings, axe, snapshot }`.
 * Useful when a caller opens the page/context itself.
 */
export async function reviewLoadedPage(page, { pageName, size, path } = {}) {
  const snapshot = await page.evaluate(collectSnapshotInPage);
  const findings = evaluateSnapshot({ page: pageName, size, snapshot });
  const axeRun = await runAxe(page);
  const axe = { page: pageName, size, ...axeRun };
  findings.push(...axeViolationsToFindings({ page: pageName, size, axe }));
  return { page: pageName, size, path, snapshot, axe, findings };
}

/**
 * Review one route at one viewport with a fresh context.
 * Caller supplies the Playwright browser and console baseURL.
 */
export async function reviewRoute({
  browser,
  baseUrl,
  pageName,
  viewport,
  path,
  fixture = buildReviewFixture(),
  screenshotDir = null,
  timeout = 20_000,
  installRoutes = installFixtureRoutes,
}) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
  });
  try {
    await installRoutes(context, { fixture });
    const page = await context.newPage();
    const target = new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).toString();
    await page.goto(target, { waitUntil: "domcontentloaded", timeout });
    await waitForPageSettled(page, { timeout, pageName, fixture });

    let screenshot = null;
    if (screenshotDir) {
      const { mkdirSync } = await import("node:fs");
      const { join } = await import("node:path");
      mkdirSync(join(screenshotDir, viewport.name), { recursive: true });
      const file = join(screenshotDir, viewport.name, `${pageName}.png`);
      const fullHeight = await page.evaluate(() =>
        Math.max(
          document.documentElement.scrollHeight,
          document.body ? document.body.scrollHeight : 0,
          window.innerHeight,
        ),
      );
      // Clip to the viewport width so a sideways-scrolling page still yields a
      // screenshot exactly as wide as the requested device (390px phone / 1440px desktop).
      await page.screenshot({
        path: file,
        fullPage: true,
        clip: { x: 0, y: 0, width: viewport.width, height: fullHeight },
      });
      screenshot = file;
    }

    const result = await reviewLoadedPage(page, { pageName, size: viewport.name, path });
    return {
      ...result,
      path,
      viewport: { width: viewport.width, height: viewport.height },
      screenshot,
    };
  } finally {
    await context.close();
  }
}

/**
 * Run the full two-page review at both viewports and build the report.
 * Options:
 *   browser  required Playwright Browser
 *   baseUrl  required console URL (Vite dev/preview or static server)
 *   fixture  optional shared M1 fixture (default: buildConsoleFixture())
 *   epicId   optional fixture epic id (default: fixture.epicId || "epic-m1")
 *   reportPath / markdownPath optional output files
 *   screenshotDir optional directory for per-page PNG evidence
 */
export async function runTwoPageReview({
  browser,
  baseUrl,
  fixture = buildReviewFixture(),
  epicId = fixture?.epicId || "epic-m1",
  reportPath = null,
  markdownPath = null,
  screenshotDir = null,
  timeout = 20_000,
  installRoutes = installFixtureRoutes,
} = {}) {
  if (!browser) throw new Error("runTwoPageReview requires a Playwright browser");
  if (!baseUrl) throw new Error("runTwoPageReview requires a baseUrl");

  const routes = reviewRoutes(epicId);
  const reviewed = [];
  const findings = [];
  const axe = [];

  for (const pageName of REVIEW_PAGES) {
    const path = routes[pageName];
    if (!path) throw new Error(`No review route for ${pageName}`);
    for (const viewport of REVIEW_VIEWPORTS) {
      const result = await reviewRoute({
        browser,
        baseUrl,
        pageName,
        viewport,
        path,
        fixture,
        screenshotDir,
        timeout,
        installRoutes,
      });
      const baseDir = reportPath ? dirname(reportPath) : markdownPath ? dirname(markdownPath) : null;
      reviewed.push({
        page: pageName,
        size: viewport.name,
        path,
        viewport: { width: viewport.width, height: viewport.height },
        screenshot: result.screenshot
          ? (baseDir ? relative(baseDir, result.screenshot) : result.screenshot).replace(/\\/g, "/")
          : null,
      });
      findings.push(...result.findings);
      axe.push(result.axe);
    }
  }

  const report = buildReviewReport({ reviewed, findings, axe });
  return writeReviewReport(report, { reportPath, markdownPath });
}

export { REVIEW_PAGES, REVIEW_VIEWPORTS };
