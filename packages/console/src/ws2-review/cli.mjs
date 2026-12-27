#!/usr/bin/env node
/**
 * Standalone WS2 review command (no live control plane):
 *
 *   node src/ws2-review/cli.mjs [--report file.json] [--markdown file.md]
 *     [--screenshots dir | --no-screenshots] [--base-url http://127.0.0.1:5173]
 *     [--epic-id epic-m1] [--no-markdown]
 *
 * Without --base-url it starts Vite for packages/console and intercepts /v1/**
 * with the shared M1 fixture in the browser. It never reads VITE_API_URL,
 * SEOS_API_URL or CONTROL_PLANE_URL, so a sentinel control plane is untouched.
 * The wiring stream can import runTwoPageReview() instead of spawning this CLI.
 */
import { dirname, join, resolve } from "node:path";
import { CONSOLE_ROOT } from "./server.mjs";

function parseArgs(argv) {
  const options = {
    baseUrl: null,
    reportPath: null,
    markdownPath: null,
    screenshotDir: null,
    noScreenshots: false,
    noMarkdown: false,
    epicId: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value == null) throw new Error(`Missing value for ${arg}`);
      index += 1;
      return value;
    };
    if (arg === "--base-url") options.baseUrl = next();
    else if (arg === "--report") options.reportPath = resolve(next());
    else if (arg === "--markdown") options.markdownPath = resolve(next());
    else if (arg === "--screenshots") options.screenshotDir = resolve(next());
    else if (arg === "--no-screenshots") options.noScreenshots = true;
    else if (arg === "--no-markdown") options.noMarkdown = true;
    else if (arg === "--epic-id") options.epicId = next();
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function usage() {
  return [
    "Usage: node src/ws2-review/cli.mjs [options]",
    "  --base-url URL        review an already running console (default: start Vite)",
    "  --report PATH         JSON report path (default: review/out/ws2-review.json)",
    "  --markdown PATH       Markdown report path (default: sibling .md)",
    "  --screenshots DIR     capture reviewed pages here (default: sibling screenshots/)",
    "  --no-screenshots      skip PNG evidence captures",
    "  --no-markdown         skip the Markdown report",
    "  --epic-id ID          fixture epic id (default: epic-m1)",
  ].join("\n");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return 0;
  }

  const reportPath = options.reportPath || join(CONSOLE_ROOT, "review/out/ws2-review.json");
  const markdownPath = options.noMarkdown
    ? null
    : options.markdownPath || reportPath.replace(/\.json$/i, "") + ".md";
  const screenshotDir = options.noScreenshots
    ? null
    : options.screenshotDir || join(dirname(reportPath), "ws2-review-screenshots");

  const { chromium } = await import("@playwright/test");
  const { runTwoPageReview } = await import("./review.mjs");
  const { startConsoleServer } = await import("./server.mjs");

  let server = null;
  let browser = null;
  try {
    let baseUrl = options.baseUrl;
    if (!baseUrl) {
      server = await startConsoleServer();
      baseUrl = server.url;
    }
    browser = await chromium.launch();
    const report = await runTwoPageReview({
      browser,
      baseUrl,
      epicId: options.epicId || undefined,
      reportPath,
      markdownPath,
      screenshotDir,
    });
    console.log(
      `WS2 review: ${report.summary.findings} finding(s), ${report.summary.axeViolations} axe-core violation(s) across ${report.summary.pagesReviewed} page/size pair(s) -> ${reportPath}`,
    );
    return 0;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) await server.close().catch(() => {});
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
  });
