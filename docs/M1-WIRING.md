# M1 wiring — Epics rename, one row per epic, screenshots/review, waiting feed, scope-gap (plus Pause and Restore)

Map of the milestone M1 streams to the indexes, routers, app config, migrations and test entry points they add or reuse. Every relative link below resolves from this file; `packages/control-plane/test/v2/m1-wiring.test.mjs` checks the links, the shared-index links and the CI/test discovery.

## Shared indexes

The shared repo indexes point here and to the per-stream records:

- [README.md](../README.md)
- [docs/README.md](README.md)
- [packages/console/README.md](../packages/console/README.md)
- [packages/control-plane/README.md](../packages/control-plane/README.md)
- [packages/mac-worker/README.md](../packages/mac-worker/README.md)
- [WS1 rename wiring](../packages/console/src/ws1-rename/WIRING.md)
- [WS2 one row integration](../packages/console/src/ws2-one/INTEGRATION.md)
- [WS1 page screenshots](../packages/console/src/ws1-page/README.md)
- [WS2 review](../packages/console/src/ws2-review/README.md)
- [WS1 waiting feed wiring](../packages/control-plane/src/ws1-server/WIRING.md)
- [WS2 scope-gap card wiring](../packages/control-plane/src/ws2-scope/WIRING.md)
- [WS1 pause wiring](../packages/control-plane/src/ws1-pause/WIRING.md)
- [WS2 Restore integration](../packages/console/src/ws2-restore/INTEGRATION.md)

## WS1 — Rename Portfolio to Epics (P0)

| Surface | Path | State | Wiring |
|---|---|---|---|
| Index / contract | [packages/console/src/ws1-rename/index.js](../packages/console/src/ws1-rename/index.js), [index.d.ts](../packages/console/src/ws1-rename/index.d.ts), [WIRING.md](../packages/console/src/ws1-rename/WIRING.md) | added | Exports the canonical Epics page/route/nav names, the `/v1/epics-summary` path, `/v1/portfolio` legacy constants and redirect/path helpers. |
| Console router | [packages/console/src/App.tsx](../packages/console/src/App.tsx) | reused, no edit | Registers `epics` with `EpicsPage` and keeps `portfolio` as `<Navigate to="/epics" replace />`; old links redirect without bouncing Back. |
| Console shell | [packages/console/src/components/Shell.tsx](../packages/console/src/components/Shell.tsx) | reused, no edit | Primary and mobile navigation already link `/epics` with the `Epics` label; no Portfolio copy. |
| Console page | [packages/console/src/pages/Epics.tsx](../packages/console/src/pages/Epics.tsx) | updated | Renders the page kicker from `EPICS_SUMMARY_PATH` (`/v1/epics-summary`) and mounts the one-row table; no page copy says Portfolio. |
| API client | [packages/console/src/api/client.ts](../packages/console/src/api/client.ts) | updated | `getEpicsOverview()` calls `EPICS_SUMMARY_PATH` (`/v1/epics-summary`); existing method binding is kept. |
| Router / API | [packages/control-plane/src/v2/routes.mjs](../packages/control-plane/src/v2/routes.mjs) | updated | Serves `GET /v1/epics-summary` and keeps `GET /v1/portfolio` as an equal alias returning the same store payload. |
| Auth / principal | [packages/control-plane/src/server.mjs](../packages/control-plane/src/server.mjs) | reused, no edit | Existing bearer authentication gate refuses missing/incorrect tokens with 401 for both summary paths before routing. |
| Fixture | [packages/console/test/fixtures/m1-console-fixture.mjs](../packages/console/test/fixtures/m1-console-fixture.mjs) | updated | Answers `/v1/epics-summary` with the same body as `/v1/portfolio` and keeps the legacy route. |
| App config | [package.json](../package.json), [packages/console/package.json](../packages/console/package.json), [.github/workflows/ci.yml](../.github/workflows/ci.yml) | reused, no edit | Root `npm test` runs `@seos/console`; the console `test/*/*.test.mjs` glob discovers `test/ws1-rename` and `test/m1`; CI runs root and console tests plus console type-check. |
| Migrations | [001_v2_init.sql](../packages/control-plane/migrations/001_v2_init.sql) | reused, no edit | **No new migration (does not apply):** the alias reuses the existing epics store query and existing tables. |
| Tests | [rename.test.mjs](../packages/console/test/ws1-rename/rename.test.mjs), [ac-001-console.test.mjs](../packages/console/test/m1/ac-001-console.test.mjs), [ac-001-api.test.mjs](../packages/console/test/m1/ac-001-api.test.mjs), [ac-001-epic-rows.test.mjs](../packages/console/test/m1/ac-001-epic-rows.test.mjs) | added / enabled | Run through root `npm test` and the console workspace suite; AC-001 tests are enabled (no `test.skip`; only `browserMissing` skips outside CI when Chromium is absent). |

## WS2 — One row per epic (P0)

| Surface | Path | State | Wiring |
|---|---|---|---|
| Index / entry | [packages/console/src/ws2-one/index.ts](../packages/console/src/ws2-one/index.ts) | added | Exports `EpicRows`, `EpicRowsTable`, the pure view-model helpers and the loader/types. |
| Slice | [EpicRows.tsx](../packages/console/src/ws2-one/EpicRows.tsx), [epic-rows.js](../packages/console/src/ws2-one/epic-rows.js), [epic-rows.d.ts](../packages/console/src/ws2-one/epic-rows.d.ts), [one-row.css](../packages/console/src/ws2-one/one-row.css), [INTEGRATION.md](../packages/console/src/ws2-one/INTEGRATION.md) | added | One row per epic with repo, current milestone, workstream counts by state, owner waiting items, `/epics/:id` link and phone-width wrapping. |
| Console mount | [packages/console/src/pages/Epics.tsx](../packages/console/src/pages/Epics.tsx) | updated | Replaces the legacy table/`DataState` with `<EpicRows />` and remounts it after creating an epic. |
| Console router | [packages/console/src/App.tsx](../packages/console/src/App.tsx) | reused, no edit | Existing `/epics` page and `/epics/:id` workspace routes already serve the row links; **no new route (does not apply)**. |
| API routes | [packages/control-plane/src/v2/routes.mjs](../packages/control-plane/src/v2/routes.mjs), [packages/control-plane/src/server.mjs](../packages/control-plane/src/server.mjs) | reused, no edit | Reads existing `/v1/epics-summary` (with `/v1/portfolio` fallback), `/v1/workstreams`, `/v1/needs-you` and `/v1/epics/:id/milestones`; **no new API route (does not apply)**. |
| Fixture | [packages/console/test/fixtures/m1-console-fixture.mjs](../packages/console/test/fixtures/m1-console-fixture.mjs) | updated | Serves milestones for both fixture epics (`epic-m1` and `epic-m0`) so the one-row page loads each row without a 404; existing summary/legacy payloads are unchanged. |
| App config | [package.json](../package.json), [packages/console/package.json](../packages/console/package.json), [.github/workflows/ci.yml](../.github/workflows/ci.yml) | reused, no edit | Existing console `test/*/*.test.mjs` glob covers `test/ws2-one` and `test/m1`; root `npm test` and CI already invoke it. |
| Migrations | [001_v2_init.sql](../packages/control-plane/migrations/001_v2_init.sql) | reused, no edit | **No new migration (does not apply):** rows read existing epics, workstreams, scope_locks, leases, events and audit_log tables plus existing milestone endpoints. |
| Tests | [epic-rows.test.mjs](../packages/console/test/ws2-one/epic-rows.test.mjs), [epic-rows-api.test.mjs](../packages/console/test/ws2-one/epic-rows-api.test.mjs), [epic-rows-browser.test.mjs](../packages/console/test/ws2-one/epic-rows-browser.test.mjs), [epic-rows-ssr.test.mjs](../packages/console/test/ws2-one/epic-rows-ssr.test.mjs), [harness.tsx](../packages/console/test/ws2-one/harness.tsx), [ac-001-epic-rows.test.mjs](../packages/console/test/m1/ac-001-epic-rows.test.mjs) | added / enabled | Run through root `npm test` and the console workspace suite; the shared AC-001 desktop/phone acceptance test uses the isolated Vite cache in [server.mjs](../packages/console/src/ws2-review/server.mjs). |

## WS1 — Page screenshots (P0)

| Surface | Path | State | Wiring |
|---|---|---|---|
| Index / entry | [packages/console/src/ws1-page/index.mjs](../packages/console/src/ws1-page/index.mjs) | added | Exports `captureConsolePages`, `startFixtureConsole`, `CONSOLE_ROUTES`, `VIEWPORTS`, `DEFAULT_OUT_DIR`, `FIXTURE_TOKEN`, `PACKAGE_ROOT`. |
| Screenshot slice | [capture.mjs](../packages/console/src/ws1-page/capture.mjs), [cli.mjs](../packages/console/src/ws1-page/cli.mjs), [README.md](../packages/console/src/ws1-page/README.md) | added | The standalone command is `node src/ws1-page/cli.mjs`. Serves the console against deterministic fixture data (`test/fixtures/m1-console-fixture.mjs`) and captures every console route at desktop (1440px) and phone (390px) widths without a live control plane. |
| Router | [packages/console/src/App.tsx](../packages/console/src/App.tsx), [packages/control-plane/src/v2/routes.mjs](../packages/control-plane/src/v2/routes.mjs) | reused, no edit | **No new console or API route (does not apply):** the capture list mirrors the existing console routes and reads the existing fixture API. |
| Shared fixture | [m1-console-fixture.mjs](../packages/console/test/fixtures/m1-console-fixture.mjs), [m1-review.mjs](../packages/console/test/fixtures/m1-review.mjs) | reused, no edit | Both WS1 capture and the WS2 review read the same deterministic fixture routes and viewport definitions. |
| App config | [packages/console/scripts/review-ui.mjs](../packages/console/scripts/review-ui.mjs), [packages/console/package.json](../packages/console/package.json) | added / updated | `npm run review:ui` is the one command; it imports `captureConsolePages` from `src/ws1-page/index.mjs` and `runTwoPageReview` from `src/ws2-review/index.mjs`, writing screenshots for every route plus the review report to `review/out/`. |
| App config | [package.json](../package.json), [.github/workflows/ci.yml](../.github/workflows/ci.yml) | reused, no edit | Root `npm test` already runs `@seos/console`; CI installs Playwright Chromium before `npm test` and runs the console suite and type-check. No configuration value changes. |
| Migrations | [001_v2_init.sql](../packages/control-plane/migrations/001_v2_init.sql) | reused, no edit | **No new migration (does not apply):** the console captures existing read-only API responses; no database schema change. |
| Tests | [capture-console.test.mjs](../packages/console/test/ws1-page/capture-console.test.mjs) | added | Runs through root `npm test` (console workspace), `packages/console` `npm test`, and CI's console test step. |

## WS2 — Review of Runtime and the epic workspace (P0)

The WS2 — Runtime and epic workspace review uses the shared fixtures and vendored axe-core.

| Surface | Path | State | Wiring |
|---|---|---|---|
| Index / entry | [packages/console/src/ws2-review/index.mjs](../packages/console/src/ws2-review/index.mjs) | added | Exports `runTwoPageReview`, `reviewRoute`, `reviewLoadedPage`, `evaluateSnapshot`, `runAxe`, `buildReviewReport`, `startConsoleServer` and the review fixtures. |
| Review slice | [review.mjs](../packages/console/src/ws2-review/review.mjs), [checks.mjs](../packages/console/src/ws2-review/checks.mjs), [constants.mjs](../packages/console/src/ws2-review/constants.mjs), [axe.mjs](../packages/console/src/ws2-review/axe.mjs), [snapshot.mjs](../packages/console/src/ws2-review/snapshot.mjs), [report.mjs](../packages/console/src/ws2-review/report.mjs), [fixture.mjs](../packages/console/src/ws2-review/fixture.mjs), [server.mjs](../packages/console/src/ws2-review/server.mjs), [cli.mjs](../packages/console/src/ws2-review/cli.mjs), [README.md](../packages/console/src/ws2-review/README.md), [vendor/axe.min.js](../packages/console/src/ws2-review/vendor/axe.min.js) | added | Reviews Runtime and the epic workspace at desktop and phone sizes against DESIGN.md and [review/CHECKLIST.md](../packages/console/review/CHECKLIST.md), with findings recorded by page/size/severity and axe-core 4.11.4 violations listed by rule. |
| Router | [packages/console/src/App.tsx](../packages/console/src/App.tsx), [packages/control-plane/src/v2/routes.mjs](../packages/control-plane/src/v2/routes.mjs) | reused, no edit | **No new route (does not apply):** the review visits the existing `/runtime` and `/epics/:id` routes through an intercepted fixture API, never a live control plane. |
| App config | [packages/console/scripts/review-ui.mjs](../packages/console/scripts/review-ui.mjs), [packages/console/package.json](../packages/console/package.json) | added / updated | `npm run review:ui` uses fixture servers for capture and review and runs `runTwoPageReview`, writing `review/out/ws2-review.json` and `review/out/ws2-review.md` from the same command as the screenshots. |
| App config | [packages/console/e2e/panels.review.spec.mjs](../packages/console/e2e/panels.review.spec.mjs), [packages/console/playwright.config.mjs](../packages/console/playwright.config.mjs), [.github/workflows/ci.yml](../.github/workflows/ci.yml) | updated / reused | The command and spec share [panel checks](../packages/console/src/ws1-page/panel-checks.mjs) for all other routes at both sizes. The command exits nonzero on failures after writing both reports. The Playwright spec remains available for `npm run test:e2e`; CI keeps its existing fixture browser setup and runs the acceptance suite via `npm test`. |
| Migrations | [001_v2_init.sql](../packages/control-plane/migrations/001_v2_init.sql) | reused, no edit | **No new migration (does not apply):** the review is read-only and stores no database rows. |
| Tests | [checks.test.mjs](../packages/console/test/ws2-review/checks.test.mjs), [readiness.test.mjs](../packages/console/test/ws2-review/readiness.test.mjs), [review.integration.test.mjs](../packages/console/test/ws2-review/review.integration.test.mjs), [m1-screenshots-review.test.mjs](../packages/console/test/acceptance/m1-screenshots-review.test.mjs), [m1-harness.test.mjs](../packages/console/test/acceptance/m1-harness.test.mjs) | added / reused | Run through root `npm test` (console workspace), `packages/console` `npm test`, and CI's console test step; `m1-screenshots-review.test.mjs` runs `npm run review:ui` with a sentinel control plane and checks rejection of an invalid Economics provider. |


## WS1 — Waiting feed (server, P0)

| Surface | Path | State | Wiring |
|---|---|---|---|
| Index / entry | [packages/control-plane/src/ws1-server/index.mjs](../packages/control-plane/src/ws1-server/index.mjs) | added | Exports `installWaitingSupport`, `listWaitingFeed`, `applyScopeDecision`, `transferScope`, `FEED_REASONS`. |
| Feed slice | [feed.mjs](../packages/control-plane/src/ws1-server/feed.mjs), [scope.mjs](../packages/control-plane/src/ws1-server/scope.mjs), [store.mjs](../packages/control-plane/src/ws1-server/store.mjs), [WIRING.md](../packages/control-plane/src/ws1-server/WIRING.md) | added | `GET /v1/needs-you` lists waiting plans and every waiting_human / awaiting_merge stream once with reason, age and clearing action; scope decisions and shares audit their reason. |
| Router | [packages/control-plane/src/v2/routes.mjs](../packages/control-plane/src/v2/routes.mjs) | updated | Imports `installWaitingSupport` from `ws1-server/index.mjs` and installs it on the v2 store after `installPauseSupport`: `installScopeCardSupport(installWaitingSupport(installPauseSupport(createV2Store(dbPath))))`. Existing `GET /v1/needs-you`, `POST /v1/workstreams/:id/scope-decision` and `POST /v1/workstreams/:id/scope/transfer` routes call the decorated store methods (no new route). |
| Console consumer | [NeedsYou.tsx](../packages/console/src/pages/NeedsYou.tsx), [ScopeEditor.tsx](../packages/console/src/components/ScopeEditor.tsx), [client.ts](../packages/console/src/api/client.ts), [App.tsx](../packages/console/src/App.tsx) | reused, no edit | Existing `/needs-you` page and scope editor bindings keep working; **no new console route (does not apply)**. |
| App config | [package.json](../package.json), [packages/control-plane/package.json](../packages/control-plane/package.json) | updated | Adds `test/ws1-server/*.test.mjs` and `test/ws2-scope/*.test.mjs` to the root `test`/`test:v2` and control-plane `test` globs. |
| App config | [.github/workflows/ci.yml](../.github/workflows/ci.yml) | reused, no edit | Existing CI entry points already run root `npm test`, root `npm run test:v2`, and package tests, so the new suites run in CI. |
| Auth / principal | [packages/control-plane/src/server.mjs](../packages/control-plane/src/server.mjs) | reused, no edit | Existing bearer authentication and owner/agent principal binding stay unchanged. |
| Migrations | [001_v2_init.sql](../packages/control-plane/migrations/001_v2_init.sql), [003_remote_launches.sql](../packages/control-plane/migrations/003_remote_launches.sql) | reused, no edit | **No new migration (does not apply):** the feed reads existing epics, workstreams, scope_locks, leases, events, audit_log and worker_heartbeats tables. |
| Tests | [installed-store.test.mjs](../packages/control-plane/test/ws1-server/installed-store.test.mjs), [waiting-http.test.mjs](../packages/control-plane/test/ws1-server/waiting-http.test.mjs), [waiting-feed-acceptance.test.mjs](../packages/control-plane/test/ws1-server/waiting-feed-acceptance.test.mjs), [m1-waiting-feed-acceptance.test.mjs](../packages/control-plane/test/v2/m1-waiting-feed-acceptance.test.mjs) | added / enabled | Run through root `npm test`, root `npm run test:v2`, and `packages/control-plane` `npm test`; AC-001 waits are enabled with no `test.skip`. |

## WS2 — Scope-gap card: Widen and resume (P0)

| Surface | Path | State | Wiring |
|---|---|---|---|
| Index / entry | [packages/control-plane/src/ws2-scope/index.mjs](../packages/control-plane/src/ws2-scope/index.mjs) | added | Exports `installScopeCardSupport`. |
| Scope-card slice | [store.mjs](../packages/control-plane/src/ws2-scope/store.mjs), [WIRING.md](../packages/control-plane/src/ws2-scope/WIRING.md) | added | Decorates the waiting feed with scope cards (requested paths, locks held by other streams, one `widen_and_resume` action) and audited `scope_widen` / `scope_transfer` decisions. |
| Router | [packages/control-plane/src/v2/routes.mjs](../packages/control-plane/src/v2/routes.mjs) | updated | Installs `installScopeCardSupport` once on the same store after `installWaitingSupport`, so the existing `/v1/needs-you`, `/v1/workstreams/:id/scope-decision` and `/v1/workstreams/:id/scope/transfer` routes serve the scope-gap card and sharing flow (no new route). |
| Console consumer | [ScopeEditor.tsx](../packages/console/src/components/ScopeEditor.tsx), [NeedsYou.tsx](../packages/console/src/pages/NeedsYou.tsx), [client.ts](../packages/console/src/api/client.ts) | reused, no edit | Existing scope-gap card UI renders `scope.current`, `scope.asked`, `scope.locks` and the widen/share actions; existing bindings are kept. |
| App config | [package.json](../package.json), [packages/control-plane/package.json](../packages/control-plane/package.json) | updated | Adds `test/ws2-scope/*.test.mjs` to the root `test`/`test:v2` and control-plane `test` globs. |
| App config | [docker-compose.v2.yml](../docker-compose.v2.yml), [.github/workflows/ci.yml](../.github/workflows/ci.yml) | reused, no edit | Existing `SEOS_OWNER_TOKEN_SHA256` binding is preserved with no value change; existing CI steps run the suite. |
| Migrations | [001_v2_init.sql](../packages/control-plane/migrations/001_v2_init.sql) | reused, no edit | **No new migration (does not apply):** widening and sharing update existing workstreams, scope_locks, events and audit_log rows atomically. |
| Tests | [scope-card-store.test.mjs](../packages/control-plane/test/ws2-scope/scope-card-store.test.mjs), [scope-card-acceptance.test.mjs](../packages/control-plane/test/ws2-scope/scope-card-acceptance.test.mjs), [fixtures.mjs](../packages/control-plane/test/ws2-scope/fixtures.mjs), [m1-waiting-feed-acceptance.test.mjs](../packages/control-plane/test/v2/m1-waiting-feed-acceptance.test.mjs) | added / enabled | Run through root `npm test`, root `npm run test:v2`, and `packages/control-plane` `npm test`. |

## WS1 — Pause stops the running agent (P0)

| Surface | Path | State | Wiring |
|---|---|---|---|
| Index / entry | [packages/control-plane/src/ws1-pause/index.mjs](../packages/control-plane/src/ws1-pause/index.mjs) | added | Exports `installPauseSupport`, `pauseWorkstream`, `createPauseWatch`, `pausedResult`, `stopAgentProcesses`. |
| Pause slice | [store.mjs](../packages/control-plane/src/ws1-pause/store.mjs), [worker.mjs](../packages/control-plane/src/ws1-pause/worker.mjs), [WIRING.md](../packages/control-plane/src/ws1-pause/WIRING.md) | added | Store pause/claim overrides and worker pause watcher. |
| Router | [packages/control-plane/src/v2/routes.mjs](../packages/control-plane/src/v2/routes.mjs) | updated | Imports `installPauseSupport` and wraps `createV2Store` (now composed with `installWaitingSupport` and `installScopeCardSupport`); `POST /v1/workstreams/:id/pause` calls `store.pauseWorkstream`. |
| Worker entry | [packages/mac-worker/src/worker.mjs](../packages/mac-worker/src/worker.mjs) | updated | Watches launch heartbeat replies (probing twice per configured heartbeat while a launch is held), stops the agent, keeps the worktree, and skips push/cleanup on pause. |
| Worker runner | [packages/mac-worker/src/run-v2-launch.mjs](../packages/mac-worker/src/run-v2-launch.mjs) | reused, no edit | Runs agent/verify/proof in launch groups that the pause watcher can stop. |
| Detached gates | [packages/mac-worker/src/verify.mjs](../packages/mac-worker/src/verify.mjs), [packages/mac-worker/src/proof.mjs](../packages/mac-worker/src/proof.mjs) | reused | Pause snapshots the launch descendants before killing the launch and detached groups, including verification shells and proof servers. |
| App config | [package.json](../package.json), [packages/control-plane/package.json](../packages/control-plane/package.json) | updated | Adds `test/ws1-pause/*.test.mjs` to the root `test`/`test:v2` and control-plane `test` globs. |
| App config | [packages/mac-worker/package.json](../packages/mac-worker/package.json), [.github/workflows/ci.yml](../.github/workflows/ci.yml) | reused, no edit | Worker test glob already covers nested tests; existing CI steps run root `npm test`, `test:v2`, and package tests. |
| Migrations | [001_v2_init.sql](../packages/control-plane/migrations/001_v2_init.sql), [003_remote_launches.sql](../packages/control-plane/migrations/003_remote_launches.sql), [005_remote_launch_heartbeat.sql](../packages/control-plane/migrations/005_remote_launch_heartbeat.sql) | reused, no edit | **No new migration (does not apply):** pause uses existing workstreams, attempts, leases, events, scope_locks and remote launch tables. |
| Tests | [pause-store.test.mjs](../packages/control-plane/test/ws1-pause/pause-store.test.mjs), [stop-launch.test.mjs](../packages/control-plane/test/ws1-pause/stop-launch.test.mjs), [pause-e2e.test.mjs](../packages/control-plane/test/ws1-pause/pause-e2e.test.mjs), [m1-acceptance.test.mjs](../packages/control-plane/test/v2/m1-acceptance.test.mjs) | added / reused | Run through root `npm test`, root `npm run test:v2`, and `packages/control-plane` `npm test`. |

## WS2 — Restore button for cancelled streams (P0)

| Surface | Path | State | Wiring |
|---|---|---|---|
| Index / UI entry | [packages/console/src/ws2-restore/RestoreButton.tsx](../packages/console/src/ws2-restore/RestoreButton.tsx), [restore-controller.js](../packages/console/src/ws2-restore/restore-controller.js), [restore-controller.d.ts](../packages/console/src/ws2-restore/restore-controller.d.ts), [INTEGRATION.md](../packages/console/src/ws2-restore/INTEGRATION.md) | added | Owner-only Restore flow; renders only for `cancelled` streams and prompts for a reason. |
| Router | [packages/control-plane/src/v2/routes.mjs](../packages/control-plane/src/v2/routes.mjs) | reused, route unchanged | Exports `restoreWorkstream` / `restoreWorkstreamForStore`; `POST /v1/workstreams/:id/restore` returns 403/E08 for non-owners, 400 for missing reason, 404 for unknown/cross-tenant ids, 409 for non-cancelled streams. |
| Auth / principal | [packages/control-plane/src/server.mjs](../packages/control-plane/src/server.mjs) | reused, no edit | Verifies `SEOS_OWNER_TOKEN_SHA256` digest and passes `principal: "owner"` only for the owner token. |
| Console mount | [packages/console/src/pages/EpicWorkspace.tsx](../packages/console/src/pages/EpicWorkspace.tsx) | reused, no edit | Mounts `RestoreButton` in the stream Ops cell and reloads timeline/workstreams on restore. |
| Console router | [packages/console/src/App.tsx](../packages/console/src/App.tsx) | reused, no edit | **No new route (does not apply):** Restore lives on the existing `/epics/:id` epic workspace. |
| Existing API client | [packages/console/src/api/client.ts](../packages/console/src/api/client.ts) | reused, no edit | Existing pause client binding stays; Restore request lives in the WS2 controller. |
| App config | [packages/console/package.json](../packages/console/package.json) | reused, no edit | `test/*/*.test.mjs` already discovers `test/ws2-restore/*` and console acceptance tests; `review:ui` already exists. |
| App config | [package.json](../package.json) | updated | Root `npm test` now runs the console workspace suite after the root node tests. |
| App config | [docker-compose.v2.yml](../docker-compose.v2.yml) | reused, no edit | Existing `SEOS_OWNER_TOKEN_SHA256` binding is preserved; no value changes. |
| Migrations | [001_v2_init.sql](../packages/control-plane/migrations/001_v2_init.sql) | reused, no edit | **No new migration (does not apply):** restore updates existing workstreams, events, audit_log, leases and scope_locks tables atomically. |
| Tests | [restore-controller.test.mjs](../packages/console/test/ws2-restore/restore-controller.test.mjs), [restore-button.test.mjs](../packages/console/test/ws2-restore/restore-button.test.mjs), [m1.test.mjs](../packages/console/test/acceptance/m1.test.mjs), [m1-screenshots-review.test.mjs](../packages/console/test/acceptance/m1-screenshots-review.test.mjs) | added / reused | Run through root `npm test` (console workspace) and the console `npm test` CI step. |

## Surfaces that do not apply

- **New migrations:** none of the M1 streams adds a migration file; existing migrations are reused unchanged.
- **New console route:** the waiting feed lives on the existing `/needs-you` page, Restore is mounted on the existing epic workspace route, and screenshots/review read the existing console routes (`/`, `/runtime`, `/epics`, `/epics/:id`, `/economics`, `/context`, `/inbox`, `/needs-you`, `/integrations/plane`, `/settings`); the Epics rename keeps `/portfolio` only as a redirect to `/epics`.
- **New API route or client binding:** the waiting feed, scope card, scope sharing, Restore and screenshot fixture reads reuse existing routes and client methods; the Epics rename adds `/v1/epics-summary` as the canonical summary path while keeping `/v1/portfolio` as an equal alias. Existing bindings and configuration values stay as they are.
- **New workspace package or CI job:** no new package or workflow job; M1 is wired into the existing `npm test`, `npm run test:v2`, and console CI steps (CI installs Playwright Chromium for the fixture browser suites).
- **New mac-worker test glob:** the worker is not changed for the waiting feed, scope-gap card, screenshots or console review; its package test already covers nested test folders.
- **New public Restore API client method:** RestoreButton uses its own controller request path; existing API bindings are kept as-is.
- **New database migration:** the screenshot/review and Epics rename/rows streams are console/fixture changes or response aliases over existing tables, so no schema change applies.
- **New dependency for accessibility review:** axe-core 4.11.4 is vendored inside the review slice, so `package.json` dependencies stay unchanged.

## Verification entry points

```bash
npm test                         # root gate: validate, node suites (including ws1-pause, ws1-server, ws2-scope, m1-wiring), console workspace (ws1-page, ws2-review, ws1-rename, ws2-one, acceptance)
npm run test:v2                  # v2 contract/control-plane suites including ws1-pause, ws1-server and ws2-scope
npm run review:ui --workspace=@seos/console  # one command: every-route screenshots + Runtime/epic-workspace review -> review/out/
cd packages/control-plane && npm test
cd packages/console && npm test
cd packages/console && npm run review:ui
```
