/**
 * Bundles the real exported WorkerStrip component and API client for Node tests,
 * stubbing only useResource so server rendering sees an already-loaded workers payload.
 * Everything else (markup, labels, status formatting) is the real console code.
 */
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = join(HERE, "..", "..");
const WORKER_STRIP = join(PKG_DIR, "src", "components", "WorkerStrip.tsx");
const API_CLIENT = join(PKG_DIR, "src", "api", "client.ts");

export async function loadWorkerStripHarness() {
  const { build } = await import("esbuild");
  const dir = mkdtempSync(join(tmpdir(), "seos-m1-console-"));
  const outfile = join(dir, "harness.cjs");

  await build({
    stdin: {
      contents: `
        import React from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import { WorkerStrip } from ${JSON.stringify(WORKER_STRIP)};
        import { api } from ${JSON.stringify(API_CLIENT)};

        export function renderWorkerStrip(payload) {
          globalThis.__M1_WORKER_STRIP_DATA__ = payload;
          return renderToStaticMarkup(React.createElement(WorkerStrip));
        }

        export function getWorkersV2() {
          return api.getWorkersV2();
        }
      `,
      resolveDir: PKG_DIR,
      loader: "jsx",
    },
    outfile,
    bundle: true,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    logLevel: "silent",
    define: {
      "process.env.NODE_ENV": '"test"',
      "import.meta.env": "{}",
    },
    plugins: [
      {
        name: "m1-stub-resource-hook",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /hooks\/useResource$|[/\\]useResource(\.[tj]s)?$/ }, () => ({
            path: "useResource",
            namespace: "m1-stub",
          }));
          pluginBuild.onLoad({ filter: /.*/, namespace: "m1-stub" }, () => ({
            contents: `
              export function useResource() {
                return {
                  state: {
                    status: "success",
                    data: globalThis.__M1_WORKER_STRIP_DATA__ || { workers: [] },
                  },
                  reload: async () => {},
                };
              }
            `,
            loader: "js",
          }));
        },
      },
    ],
  });

  const loaded = createRequire(import.meta.url)(outfile);
  return {
    render(payload) {
      return loaded.renderWorkerStrip(payload);
    },
    getWorkersV2() {
      return loaded.getWorkersV2();
    },
    dispose() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
