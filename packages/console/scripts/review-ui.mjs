#!/usr/bin/env node
/**
 * One command for M1 WS1 + WS2:
 * 1. serve the console against the deterministic fixture data and capture every
 *    route at desktop (1440px) and phone (390px) widths (src/ws1-page), and
 * 2. review Runtime and the epic workspace from the same fixture data against
 *    DESIGN.md / CHECKLIST.md plus axe-core (src/ws2-review).
 *
 * No live control plane is started or contacted. Outputs go to review/out/.
 */
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { captureConsolePages, DEFAULT_OUT_DIR } from "../src/ws1-page/index.mjs";
import { runTwoPageReview, startConsoleServer } from "../src/ws2-review/index.mjs";

function parseArgs(argv) {
  const options = { outDir: DEFAULT_OUT_DIR };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--out" || arg === "-o") {
      const value = argv[index + 1];
      if (!value) throw new Error(`${arg} needs a directory`);
      options.outDir = resolve(value);
      index += 1;
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) throw new Error("--out needs a directory");
      options.outDir = resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function usage() {
  return [
    "Usage: node scripts/review-ui.mjs [--out <dir>]",
    "",
    "Captures every console route at desktop and phone widths against fixture data,",
    "then writes the Runtime and epic workspace review (JSON, Markdown, axe-core by rule).",
    `Default output: ${DEFAULT_OUT_DIR}`,
  ].join("\n");
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(usage());
    return;
  }

  const outDir = options.outDir;
  await mkdir(outDir, { recursive: true });

  const panelFailures = [];
  const capture = await captureConsolePages({ outDir, panelFailures });
  const routeCount = new Set(capture.screenshots.map((shot) => shot.route)).size;
  const viewportCount = new Set(capture.screenshots.map((shot) => shot.viewport)).size;

  const server = await startConsoleServer();
  let browser = null;
  let report;
  try {
    browser = await chromium.launch();
    report = await runTwoPageReview({
      browser,
      baseUrl: server.url,
      reportPath: join(outDir, "ws2-review.json"),
      markdownPath: join(outDir, "ws2-review.md"),
    });
  } finally {
    if (browser) await browser.close().catch(() => {});
    await server.close().catch(() => {});
  }

  console.log(
    `Captured ${capture.screenshots.length} fixture screenshots ` +
      `(${routeCount} routes x ${viewportCount} viewports) -> ${outDir}`,
  );
  console.log(
    `WS2 review: ${report.summary.findings} finding(s), ` +
      `${report.summary.axeViolations} axe-core violation(s) across ` +
      `${report.summary.pagesReviewed} page/size pair(s) -> ${join(outDir, "ws2-review.json")}`,
  );

  if (panelFailures.length) {
    console.error(panelFailures.join("\n"));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exitCode = 1;
});
