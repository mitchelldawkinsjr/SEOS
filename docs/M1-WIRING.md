# M1 wiring — Waiting feed and scope-gap card (plus Pause and Restore)

Map of the milestone M1 streams to the indexes, routers, app config, migrations and test entry points they add or reuse. Every relative link below resolves from this file; `packages/control-plane/test/v2/m1-wiring.test.mjs` checks the links and the CI/test discovery.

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

## Earlier M1 wiring — Pause and Restore

### WS1 — Pause stops the running agent (P0)

| Surface | Path | State | Wiring |
|---|---|---|---|
| Index / entry | [packages/control-plane/src/ws1-pause/index.mjs](../packages/control-plane/src/ws1-pause/index.mjs) | added | Exports `installPauseSupport`, `pauseWorkstream`, `createPauseWatch`, `pausedResult`, `stopAgentProcesses`. |
| Pause slice | [packages/control-plane/src/ws1-pause/store.mjs](../packages/control-plane/src/ws1-pause/store.mjs), [worker.mjs](../packages/control-plane/src/ws1-pause/worker.mjs), [WIRING.md](../packages/control-plane/src/ws1-pause/WIRING.md) | added | Store pause/claim overrides and worker pause watcher. |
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
- **New console route:** the waiting feed lives on the existing `/needs-you` page and Restore is mounted on the existing epic workspace route, so the console router is unchanged.
- **New API route or client binding:** the waiting feed, scope card, scope sharing and Restore reuse existing routes and client methods; existing bindings and configuration values stay as they are.
- **New workspace package or CI job:** no new package or workflow job; M1 is wired into the existing `npm test`, `npm run test:v2`, and console CI steps.
- **New mac-worker test glob:** the worker is not changed for the waiting feed or scope-gap card; its package test already covers nested test folders.
- **New public Restore API client method:** RestoreButton uses its own controller request path; existing API bindings are kept as-is.

## Verification entry points

```bash
npm test                         # root gate: validate, node suites (including ws1-pause, ws1-server, ws2-scope), console workspace
npm run test:v2                  # v2 contract/control-plane suites including ws1-pause, ws1-server and ws2-scope
cd packages/control-plane && npm test
cd packages/console && npm test
```
