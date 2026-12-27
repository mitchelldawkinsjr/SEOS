#!/usr/bin/env node
/**
 * One command: capture every console route at desktop and phone sizes against
 * fixture data, with no live control plane.
 *
 * Usage (from packages/console):
 *   node src/ws1-page/cli.mjs [--out <dir>]
 */
import { captureConsolePages, DEFAULT_OUT_DIR } from "./capture.mjs";

function usage() {
  return [
    "Usage: node src/ws1-page/cli.mjs [--out <dir>]",
    "",
    "Serves the console against deterministic fixture data and writes screenshots",
    "for every route at desktop (1440px) and phone (390px) widths.",
    `Default output: ${DEFAULT_OUT_DIR}`,
  ].join("\n");
}

function parseArgs(argv) {
  const options = { help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--out" || arg === "-o") {
      const value = argv[index + 1];
      if (!value) throw new Error(`${arg} needs a directory`);
      options.outDir = value;
      index += 1;
    } else if (arg.startsWith("--out=")) {
      options.outDir = arg.slice("--out=".length);
      if (!options.outDir) throw new Error("--out needs a directory");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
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

  const result = await captureConsolePages({ outDir: options.outDir });
  const routeCount = new Set(result.screenshots.map((shot) => shot.route)).size;
  const viewportCount = new Set(result.screenshots.map((shot) => shot.viewport)).size;
  console.log(
    `Captured ${result.screenshots.length} fixture screenshots ` +
      `(${routeCount} routes x ${viewportCount} viewports) -> ${result.outDir}`,
  );
  console.log(`Manifest: ${result.manifestPath}`);
}

main().catch((error) => {
  console.error(error?.stack || String(error));
  process.exitCode = 1;
});
