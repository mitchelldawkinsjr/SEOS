# @seos/console

Command Center console for SEOS V2 (React + Vite). It talks to the control
plane over HTTP using `src/api/client.ts`; no server code is imported here.

## Run

```bash
npm install
npm run dev -- --port 5174      # from packages/console
npm test                        # unit, acceptance and fixture browser suites
npm run review:ui               # one command: screenshots + Runtime/epic workspace review
```

`npm run review:ui` serves the console against deterministic fixture data
(`test/fixtures/m1-console-fixture.mjs`), captures every route at desktop
(1440px) and phone (390px) widths, and writes the Runtime + epic workspace
review (findings with page/size/severity and axe-core violations by rule) to
`review/out/`. On the other routes, the same command checks horizontal
overflow, raw values and timestamps, unnamed buttons and browser errors.
It reports the route and viewport and exits nonzero on a failed check.

## Design and review

- [DESIGN.md](DESIGN.md) — Obsidian Precision design system.
- [review/CHECKLIST.md](review/CHECKLIST.md) — data-display and accessibility checklist used by the review.
- [M1 wiring map](../../docs/M1-WIRING.md) — index, router, app config and CI wiring for every M1 console slice.

## M1 slices

- [WS1 Page screenshots](src/ws1-page/README.md) — fixture-backed capture of every route at both sizes.
- [WS2 Runtime and epic workspace review](src/ws2-review/README.md) — DESIGN/checklist findings plus axe-core by rule.
- [WS1 Portfolio to Epics rename](src/ws1-rename/WIRING.md) — `/epics` canonical route, `/portfolio` redirect, `/v1/epics-summary` alias.
- [WS2 One row per epic](src/ws2-one/INTEGRATION.md) — Epics rows slice and its integration contract.
- [WS2 Restore button](src/ws2-restore/INTEGRATION.md) — owner-only restore flow on the epic workspace.
