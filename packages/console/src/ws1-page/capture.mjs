/**
 * WS1 — Page screenshots.
 *
 * Serves the console from an in-process Vite dev server against deterministic
 * fixture data (no live control plane) and captures every console route at the
 * desktop and phone viewport sizes.
 *
 * The fixture backend is the shared m1-console-fixture server; requests from
 * the page go same-origin to Vite and are proxied under /v1 so the browser
 * never needs CORS preflight and never leaves localhost.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { checkPanel, watchPanelErrors } from "./panel-checks.mjs";
import { createServer as createViteServer } from "vite";
import {
  CONSOLE_ROUTES,
  REVIEW_PAGES,
  VIEWPORTS,
  buildConsoleFixture,
  createFixtureServer,
} from "../../test/fixtures/m1-console-fixture.mjs";

export { CONSOLE_ROUTES, VIEWPORTS };

/** The console package root (works from a copied checkout too). */
export const PACKAGE_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
export const DEFAULT_OUT_DIR = join(PACKAGE_ROOT, "review", "out");
export const FIXTURE_TOKEN = "seos-m1-fixture-token";
export const PAGE_LOADING_TEXT = "Fetching control-plane state…";

function trimTrailingSlash(url) {
  return String(url).replace(/\/+$/, "");
}

function freeLocalPort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error("No free local port"))));
    });
  });
}

function pngSize(bytes) {
  if (bytes.length < 24) return null;
  const signature = "89504e470d0a1a0a";
  if (bytes.subarray(0, 8).toString("hex") !== signature) return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/**
 * Launch Chromium, falling back to an installed Chrome/Edge channel when the
 * Playwright browser bundle is not present (e.g. CI images with system Chrome).
 */
async function launchBrowser() {
  const attempts = [
    () => chromium.launch(),
    () => chromium.launch({ channel: "chrome" }),
    () => chromium.launch({ channel: "msedge" }),
  ];
  let lastError;
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

/**
 * Start the fixture backend plus Vite serving packages/console with /v1
 * proxied to the fixture. Returns a handle used by captureConsolePages().
 */
export async function startFixtureConsole({ rootDir = PACKAGE_ROOT, fixture } = {}) {
  const data = fixture ?? buildConsoleFixture();
  const fixtureServer = await createFixtureServer({ fixture: data });
  let vite;
  let cacheDir;
  try {
    cacheDir = await mkdtemp(join(tmpdir(), "seos-ws1-vite-"));
    const port = await freeLocalPort();
    vite = await createViteServer({
      root: rootDir,
      configFile: join(rootDir, "vite.config.ts"),
      // The React plugin only skips Babel on paths with a node_modules segment.
      cacheDir: join(cacheDir, "node_modules"),
      logLevel: "silent",
      server: {
        host: "127.0.0.1",
        port,
        strictPort: true,
        proxy: {
          "/v1": {
            target: fixtureServer.url,
            changeOrigin: true,
          },
        },
      },
      // Pre-bundle the React runtime entries so dev mode never serves CJS
      // dependencies (e.g. cookie) without their named ESM exports.
      optimizeDeps: {
        noDiscovery: true,
        include: ["react", "react-dom/client", "react-router-dom"],
      },
    });
    await vite.listen();
    const address = vite.httpServer?.address();
    const localUrl = vite.resolvedUrls?.local?.[0];
    const baseUrl = trimTrailingSlash(
      localUrl || `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`,
    );
    if (!baseUrl) throw new Error("Vite did not report a local URL for the fixture console.");
    return {
      baseUrl,
      fixture: data,
      fixtureRequests: fixtureServer.requests,
      async close() {
        try {
          await vite?.close();
        } finally {
          try {
            await fixtureServer.close();
          } finally {
            if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
          }
        }
      },
    };
  } catch (error) {
    try {
      await vite?.close();
    } catch {
      /* best effort */
    }
    try {
      await fixtureServer.close();
    } catch {
      /* best effort */
    }
    if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
    throw error;
  }
}

async function waitForRouteReady(page, route, viewport) {
  try {
    await page.waitForSelector("h1", { timeout: 20_000 });
    await page.waitForFunction(
      (loadingText) => !document.body.innerText.includes(loadingText),
      PAGE_LOADING_TEXT,
      { timeout: 20_000 },
    );
  } catch (error) {
    throw new Error(
      `Route ${route.name} (${route.path}) did not render at ${viewport.name} width: ${error.message}`,
      { cause: error },
    );
  }
  // Let React flush the data render before capturing.
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

async function assertFixtureRendered(page, route) {
  const failure = page.locator("#seos-token:visible, .state-error:visible").first();
  if (await failure.count()) {
    const detail = await failure.evaluate((element) =>
      element.id === "seos-token" ? "Sign-in prompt displayed" : element.innerText,
    );
    throw new Error(`Fixture failed for ${route.path}: ${detail}`);
  }
}

async function captureRoute(page, { baseUrl, route, viewport, outDir }) {
  let unauthorized = false;
  page.on("response", (response) => {
    if (response.status() === 401 && new URL(response.url()).pathname.startsWith("/v1/")) {
      unauthorized = true;
    }
  });
  const response = await page.goto(`${baseUrl}${route.path}`, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
  if (response && response.status() >= 400) {
    throw new Error(
      `Route ${route.name} (${route.path}) returned HTTP ${response.status()} at ${viewport.name} width.`,
    );
  }
  await waitForRouteReady(page, route, viewport);
  if (new URL(page.url()).pathname !== route.path) {
    throw new Error(`Expected ${route.path}, rendered ${page.url()}`);
  }
  if (unauthorized) throw new Error(`Fixture failed for ${route.path}: HTTP 401`);
  await assertFixtureRendered(page, route);

  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    scrollHeight: Math.max(
      document.documentElement.scrollHeight,
      document.body?.scrollHeight ?? 0,
    ),
  }));
  const relativeFile = `${viewport.name}/${route.name}.png`;
  const file = join(outDir, viewport.name, `${route.name}.png`);
  await mkdir(join(outDir, viewport.name), { recursive: true });
  await page.screenshot({
    path: file,
    fullPage: true,
    animations: "disabled",
    caret: "hide",
  });

  let bytes = await readFile(file);
  let size = pngSize(bytes);
  if (!size) throw new Error(`Screenshot ${relativeFile} is not a valid PNG.`);

  // A page wider than the viewport can make Playwright's full-page capture
  // exceed the requested width. Keep the capture at the exact viewport width
  // by clipping the horizontal overflow out of the image; the overflow itself
  // is reported in the manifest for the review stream.
  if (size.width !== viewport.width) {
    const height = Math.max(metrics.scrollHeight, viewport.height);
    await page.screenshot({
      path: file,
      fullPage: true,
      animations: "disabled",
      caret: "hide",
      clip: { x: 0, y: 0, width: viewport.width, height },
    });
    bytes = await readFile(file);
    size = pngSize(bytes);
    if (!size || size.width !== viewport.width) {
      throw new Error(`Screenshot ${relativeFile} must be a ${viewport.width}px wide PNG.`);
    }
  }

  return {
    route: route.name,
    path: route.path,
    viewport: viewport.name,
    width: viewport.width,
    height: viewport.height,
    file: relativeFile,
    pixelWidth: size.width,
    pixelHeight: size.height,
    overflowX: Math.max(0, metrics.scrollWidth - metrics.clientWidth),
  };
}

/**
 * Capture every console route at every viewport against fixture data.
 * Returns the screenshot records plus the fixture request log.
 */
export async function captureConsolePages({
  outDir = DEFAULT_OUT_DIR,
  rootDir = PACKAGE_ROOT,
  fixture,
  panelFailures,
  routes = CONSOLE_ROUTES,
  viewports = VIEWPORTS,
} = {}) {
  const resolvedOutDir = resolve(outDir);
  await mkdir(resolvedOutDir, { recursive: true });

  const runtime = await startFixtureConsole({ rootDir, fixture });
  let browser;
  const screenshots = [];
  try {
    browser = await launchBrowser();
    for (const viewport of viewports) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        deviceScaleFactor: 1,
        locale: "en-US",
        timezoneId: "UTC",
        reducedMotion: "reduce",
        colorScheme: "dark",
      });
      try {
        await context.addInitScript(
          ({ apiUrl, token }) => {
            window.__SEOS__ = { ...(window.__SEOS__ || {}), apiUrl, token };
          },
          { apiUrl: runtime.baseUrl, token: FIXTURE_TOKEN },
        );
        // Fixture mode is offline: never let the page reach anything but the
        // local fixture console (external font CDNs are aborted).
        await context.route("**/*", (route) => {
          const requestUrl = new URL(route.request().url());
          if (requestUrl.origin === runtime.baseUrl) return route.continue();
          // An aborted stylesheet logs a console error, which the panel checks would blame on the page.
          if (requestUrl.hostname === "fonts.googleapis.com") {
            return route.fulfill({ status: 200, contentType: "text/css", body: "" });
          }
          return route.abort();
        });

        for (const route of routes) {
          const page = await context.newPage();
          try {
            const check = panelFailures && !REVIEW_PAGES.includes(route.name);
            const errors = check && watchPanelErrors(page);
            const shot = await captureRoute(page, {
              baseUrl: runtime.baseUrl,
              route,
              viewport,
              outDir: resolvedOutDir,
            });
            screenshots.push(shot);
            if (check) {
              try {
                await checkPanel(page, errors);
              } catch (error) {
                panelFailures.push(`${route.path} (${viewport.name}): ${error.message}`);
              }
            }
          } finally {
            await page.close().catch(() => {});
          }
        }
      } finally {
        await context.close().catch(() => {});
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await runtime.close();
  }

  const manifest = {
    schema: "seos.console.screenshots.v1",
    fixture: {
      epicId: runtime.fixture.epicId,
      now: runtime.fixture.now,
      liveControlPlane: false,
    },
    viewports: viewports.map(({ name, width, height }) => ({ name, width, height })),
    routes: routes.map(({ name, path }) => ({ name, path })),
    screenshots,
  };
  const manifestPath = join(resolvedOutDir, "screenshots.json");
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  return {
    outDir: resolvedOutDir,
    manifestPath,
    screenshots,
    fixtureRequests: [...runtime.fixtureRequests],
  };
}
