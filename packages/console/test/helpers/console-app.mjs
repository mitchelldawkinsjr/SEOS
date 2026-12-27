import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const PKG_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

function walkRoutes(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) walkRoutes(child, out);
    return out;
  }
  if (!node || typeof node !== "object" || !node.props) return out;
  if (node.props.element) {
    const element = node.props.element;
    out.push({
      path: node.props.path ?? null,
      component: element?.type?.name ?? null,
      redirect: element?.props?.to ?? null,
      replace: Boolean(element?.props?.replace),
    });
  }
  if (node.props.children !== undefined) walkRoutes(node.props.children, out);
  return out;
}

function withBrowserGlobals(run) {
  const previousLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: () => "test-token",
      setItem: () => {},
      removeItem: () => {},
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      __SEOS__: { token: "test-token", apiUrl: "http://127.0.0.1:1" },
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
    },
  });
  try {
    return run();
  } finally {
    if (previousLocalStorage) {
      Object.defineProperty(globalThis, "localStorage", previousLocalStorage);
    } else {
      delete globalThis.localStorage;
    }
    if (previousWindow) {
      Object.defineProperty(globalThis, "window", previousWindow);
    } else {
      delete globalThis.window;
    }
  }
}

/**
 * Load the real exported console <App /> through esbuild and render routes
 * with react-dom/server. The returned route table comes from the rendered
 * React element tree, so redirects and page components are checked as wired.
 */
export async function loadConsoleApp() {
  const { build } = await import("esbuild");
  const dir = mkdtempSync(join(tmpdir(), `seos-console-app-${randomUUID().slice(0, 6)}-`));
  const outfile = join(dir, "app.cjs");
  const appEntry = join(PKG_DIR, "src", "App.tsx");

  await build({
    stdin: {
      contents: `
        import React from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import { MemoryRouter } from "react-router-dom";
        import { App } from ${JSON.stringify(appEntry)};

        export function renderPath(path) {
          return renderToStaticMarkup(
            React.createElement(
              MemoryRouter,
              { initialEntries: [path] },
              React.createElement(App),
            ),
          );
        }

        export function appElement() {
          return App();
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
    define: { "process.env.NODE_ENV": '"test"' },
  });

  const loaded = createRequire(import.meta.url)(outfile);

  return {
    renderPath(path) {
      return withBrowserGlobals(() => loaded.renderPath(path));
    },
    routes() {
      return withBrowserGlobals(() => walkRoutes(loaded.appElement()));
    },
    dispose() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
