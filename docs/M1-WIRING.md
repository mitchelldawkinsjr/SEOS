# M1 wiring — Pause and Restore

Map of the milestone M1 streams to the indexes, routers, app config, migrations and test entry points they add or reuse. Every relative link below resolves from this file; `packages/control-plane/test/v2/m1-wiring.test.mjs` checks the links and the CI/test discovery.

## WS1 — Pause stops the running agent (P0)

| Surface | Path | State | Wiring |
|---|---|---|---|
| Index / entry | [packages/control-plane/src/ws1-pause/index.mjs](../packages/control-plane/src/ws1-pause/index.mjs) | added | Exports `installPauseSupport`, `pauseWorkstream`, `createPauseWatch`, `pausedResult`, `stopAgentProcesses`. |
| Pause slice | [packages/control-plane/src/ws1-pause/store.mjs](../packages/control-plane/src/ws1-pause/store.mjs), [worker.mjs](../packages/control-plane/src/ws1-pause/worker.mjs), [WIRING.md](../packages/control-plane/src/ws1-pause/WIRING.md) | added | Store pause/claim overrides and worker pause watcher. |
| Router | [packages/control-plane/src/v2/routes.mjs](../packages/control-plane/src/v2/routes.mjs) | reused, no edit | Imports `installPauseSupport` and wraps `createV2Store`; `POST /v1/workstreams/:id/pause` calls `store.pauseWorkstream`. |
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
| Router | [packages/control-plane/src/v2/routes.mjs](../packages/control-plane/src/v2/routes.mjs) | reused, no edit | Exports `restoreWorkstream` / `restoreWorkstreamForStore`; `POST /v1/workstreams/:id/restore` returns 403/E08 for non-owners, 400 for missing reason, 404 for unknown/cross-tenant ids, 409 for non-cancelled streams. |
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

- **New migrations:** neither stream adds a migration file; existing migrations are reused unchanged.
- **New console route:** Restore is mounted on the existing epic workspace route, so the console router is unchanged.
- **New workspace package or CI job:** no new package or workflow job; M1 is wired into the existing `npm test`, `npm run test:v2`, and console CI steps.
- **New mac-worker test glob:** the worker package test already covers nested test folders and the WS1 worker flow is exercised through the control-plane suite.
- **New public Restore API client method:** RestoreButton uses its own controller request path; existing API bindings are kept as-is.

## Verification entry points

```bash
npm test                         # root gate: validate, node suites (including ws1-pause), console workspace
npm run test:v2                  # v2 contract/control-plane suites including ws1-pause
cd packages/control-plane && npm test
cd packages/console && npm test
```
