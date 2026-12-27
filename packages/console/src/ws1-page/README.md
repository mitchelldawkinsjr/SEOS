# WS1 — Page screenshots

Serves the console against the shared deterministic fixture data
(`test/fixtures/m1-console-fixture.mjs`) with an in-process Vite dev server and
captures every console route at desktop (`1440x900`) and phone (`390x844`)
widths using Playwright Chromium. No live control plane is started or
contacted, and external requests (font CDNs) are aborted.

## One command

From `packages/console`:

```sh
node src/ws1-page/cli.mjs [--out <dir>]
```

Default output is `packages/console/review/out`:

```
review/out/
  desktop/<route>.png
  phone/<route>.png
  screenshots.json
```

Each PNG is a full-page capture at the exact viewport width. Horizontal
overflow is clipped from the image width and recorded per shot as `overflowX`
in `screenshots.json` for the WS2 review.

## Wiring

The console package's `review:ui` script (owned by the wiring stream) can run
this command, or import the module:

```js
import {
  captureConsolePages,
  DEFAULT_OUT_DIR,
  CONSOLE_ROUTES,
  VIEWPORTS,
} from "./src/ws1-page/capture.mjs";

const result = await captureConsolePages({ outDir: DEFAULT_OUT_DIR });
// result.screenshots: [{ route, path, viewport, file, pixelWidth, pixelHeight, overflowX }]
// result.fixtureRequests: [{ method, path }]
```

`captureConsolePages` accepts `outDir`, `rootDir`, `fixture`, `routes` and
`viewports` overrides. `screenshots.json` is not a WS2 review report.

## Tests

```sh
node --test test/ws1-page/capture-console.test.mjs
```
