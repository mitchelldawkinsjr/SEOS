/**
 * Scaffold contract for packages/console.
 *
 * These assertions guard the runnable skeleton itself — manifest, build config,
 * entry point/router, and the src/<area> + test/<area> layout — so a missing or
 * mis-wired scaffold fails `npm test` without needing a live control plane.
 * Feature slices add their own tests under test/<area>/.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (relative) => readFileSync(join(pkgDir, relative), "utf8");

test("package manifest declares the console scripts and workspace identity", () => {
  const manifest = JSON.parse(read("package.json"));
  assert.equal(manifest.name, "@seos/console");
  assert.equal(manifest.private, true);
  assert.equal(manifest.type, "module");
  for (const script of ["dev", "build", "preview", "test", "test:e2e"]) {
    assert.ok(manifest.scripts?.[script], `missing script: ${script}`);
  }
  assert.match(manifest.engines?.node ?? "", />=\s*20/);
});

test("build and type-check config are present", () => {
  const vite = read("vite.config.ts");
  assert.match(vite, /@vitejs\/plugin-react/);
  assert.match(vite, /server:/);

  const tsconfig = JSON.parse(read("tsconfig.json"));
  const references = (tsconfig.references ?? []).map((ref) => ref.path);
  assert.ok(references.includes("./tsconfig.app.json"));
  assert.ok(references.includes("./tsconfig.node.json"));
  assert.ok(existsSync(join(pkgDir, "tsconfig.app.json")));
  assert.ok(existsSync(join(pkgDir, "tsconfig.node.json")));
});

test("entry point mounts the app on #root and loads runtime config first", () => {
  const html = read("index.html");
  assert.match(html, /<div id="root"><\/div>/);
  assert.match(html, /<script type="module" src="\/src\/main\.tsx"><\/script>/);
  assert.match(html, /<script src="\/config\.js"><\/script>/);
  assert.ok(
    html.indexOf("/config.js") < html.indexOf("/src/main.tsx"),
    "config.js must load before the app bundle",
  );

  const main = read("src/main.tsx");
  assert.match(main, /createRoot\(/);
  assert.match(main, /BrowserRouter/);
  assert.match(main, /<App \/>/);
});

test("router exposes every top-level page route", () => {
  const app = read("src/App.tsx");
  for (const path of [
    "runtime",
    "epics",
    "portfolio",
    "epics/:id",
    "economics",
    "context",
    "inbox",
    "needs-you",
    "approvals",
    "integrations/plane",
    "settings",
  ]) {
    assert.ok(app.includes(`path="${path}"`), `missing route: ${path}`);
  }
  assert.match(app, /<Route element=\{<Shell \/>\}>/);
  assert.match(app, /<Navigate to="\/" replace \/>/);
});

test("dev server starts and serves the app shell and entry point", async () => {
  const server = await createServer({
    root: pkgDir,
    configFile: join(pkgDir, "vite.config.ts"),
    logLevel: "silent",
    // The file watcher's first scan can outlive close(); the watches it adds late keep this process alive for good.
    // `watch: null` would be dropped when Vite merges in vite.config.ts, so ignore every path instead.
    server: { host: "127.0.0.1", port: 0, watch: { ignored: () => true } },
    // close() hangs if it interrupts the startup dependency scan, so skip the scan.
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    await server.listen();
    const url = server.resolvedUrls?.local?.[0];
    assert.ok(url, "vite did not report a local URL");

    const page = await fetch(url);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<div id="root"><\/div>/);
    assert.match(html, /src="\/src\/main\.tsx"/);

    const entry = await fetch(new URL("/src/main.tsx", url));
    assert.equal(entry.status, 200);
    assert.match(await entry.text(), /createRoot/);
  } finally {
    await server.close();
  }
});

test("CI runs the console scaffold tests and type-check", () => {
  const ci = readFileSync(
    join(pkgDir, "..", "..", ".github", "workflows", "ci.yml"),
    "utf8",
  );
  assert.match(ci, /run: npm test\s+working-directory: packages\/console/);
  assert.match(ci, /run: npx tsc -b\s+working-directory: packages\/console/);
});

test("src and test use the area layout feature slices fill", () => {
  for (const area of ["api", "components", "hooks", "lib", "pages"]) {
    assert.ok(existsSync(join(pkgDir, "src", area)), `missing src/${area}`);
  }
  assert.ok(existsSync(join(pkgDir, "test")), "missing test/");
  assert.ok(existsSync(join(pkgDir, "test", "skeleton")), "missing test/skeleton");
});
