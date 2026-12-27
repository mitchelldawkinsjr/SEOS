# WS2 — Runtime and epic workspace review

Deterministic review slice for the two M1 pages at **desktop (1440×900)** and
**phone (390×844)**. It combines:

- a data-display/DESIGN.md checklist evaluated on the live DOM snapshot
  (overflow, raw values/timestamps, casing, amber usage, primary actions,
  repeated button names, table alignment, internal-id labels), and
- real `axe-core` 4.11.4 runs (vendored in `vendor/` so no shared manifest edit
  is needed), reported by axe rule id.

## Run it

From `packages/console`:

```bash
node src/ws2-review/cli.mjs
# optional flags: --base-url, --report, --markdown, --screenshots, --no-screenshots
```

By default it starts Vite itself, intercepts `/v1/**` with the shared M1 fixture
in the browser (never touching `VITE_API_URL`/`CONTROL_PLANE_URL` sentinels),
captures the two pages at both sizes as evidence, and writes:

- `review/out/ws2-review.json` — `reviewed`, `findings`, `axe`, `axeRules`,
  `checklist`, `summary`
- `review/out/ws2-review.md` — human-readable report grouped by page
- `review/out/ws2-review-screenshots/<size>/<page>.png`

## Wiring into `npm run review:ui`

The wiring stream can either call the CLI with `--base-url` pointing at the
console server it already started, or import the API:

```js
import { runTwoPageReview } from "./src/ws2-review/index.mjs";
const report = await runTwoPageReview({ browser, baseUrl, reportPath, screenshotDir });
```

`runTwoPageReview` accepts an optional `fixture`, `epicId`, `installRoutes`, and
reuses the same M1 fixture public entry points. `reviewRoute` /
`reviewLoadedPage` are exported for sharing a Playwright context/page with WS1.
