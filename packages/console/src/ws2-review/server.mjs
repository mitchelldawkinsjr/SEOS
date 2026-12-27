/**
 * Small Vite dev-server helper for the standalone WS2 CLI and tests.
 * Binds an ephemeral localhost port and never depends on VITE_API_URL or any
 * control-plane environment variable (fixture data is served in-page).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CONSOLE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

export async function startConsoleServer({ root = CONSOLE_ROOT, port = null } = {}) {
  const { createServer } = await import("vite");
  const listenPort = port ?? (await freePort());
  // Test files run at the same time. On the default cache they rebuild each other's dependencies, and a page
  // that is loading then never renders.
  const cacheDir = mkdtempSync(join(tmpdir(), "seos-console-vite-"));
  const vite = await createServer({
    root,
    // The React plugin only skips Babel on paths with a node_modules segment; without it every cold load compiles react-dom.
    cacheDir: join(cacheDir, "node_modules"),
    configFile: join(root, "vite.config.ts"),
    logLevel: "silent",
    // Nothing edits files during a review, and a watcher still scanning at close() keeps the process alive.
    server: { host: "127.0.0.1", port: listenPort, strictPort: true, watch: { ignored: () => true } },
    optimizeDeps: {
      // Keep the runtime URLs stable while the browser loads the module graph.
      noDiscovery: true,
      include: [
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "react-router-dom",
      ],
    },
  });
  await vite.listen();
  const resolved = vite.resolvedUrls?.local?.[0];
  const url = (resolved || `http://127.0.0.1:${listenPort}/`).replace(/\/$/, "");
  return { url, port: listenPort, close: () => vite.close().finally(() => rmSync(cacheDir, { recursive: true, force: true })) };
}
