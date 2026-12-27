# WS1 pause wiring

This folder owns the pause implementation; the wiring stream links it into shared files.

## Control plane (`packages/control-plane`)

1. In `src/v2/routes.mjs` (or at the end of `createV2Store` in `src/v2/store.mjs`), call
   `installPauseSupport(store)` once after the v2 store is created:

   ```js
   import { installPauseSupport } from "./ws1-pause/index.mjs"; // from src/v2/routes.mjs
   // or from src/v2/store.mjs: "../ws1-pause/index.mjs"
   installPauseSupport(store);
   ```

   `installPauseSupport` overrides `store.pauseWorkstream` and `store.claimWorkstream` on the
   returned store:
   - pause stays owner-only (agents get 403/E08), moves the stream to `waiting_human`, releases
     its lease, parks active attempts, fails queued/claimed `remote_launches` with
     `{ code: "paused", message: reason, actor }`, and records the paused blocker event with
     `payload.code="paused"`, `payload.actor` and `payload.summary=reason`;
   - because a failed launch is no longer `claimed`, `store.heartbeatRemoteLaunch` returns
     `false` (any worker), and a late `completeRemoteLaunch` is ignored as a duplicate;
   - paused streams keep their `scope_locks`; on resume, `claimWorkstream` re-acquires the
     same locks in one transaction instead of tripping the unique scope constraint.

2. Add the WS1 test folder to the test globs (root `package.json` and/or
   `packages/control-plane/package.json`):

   ```text
   packages/control-plane/test/ws1-pause/*.test.mjs
   ```

3. Enable the AC-001 pause tests in `packages/control-plane/test/v2/m1-acceptance.test.mjs`
   (the two tests covering pause/worker stop/late completion/resume).

## Mac worker (`packages/mac-worker/src/worker.mjs`)

Import the tested watcher (relative path from `packages/mac-worker/src`):

```js
import { createPauseWatch, pausedResult } from "../../control-plane/src/ws1-pause/worker.mjs";
const pauseWatch = createPauseWatch({ ppid: process.pid });
```

Then:

1. After claiming a V2 launch (`currentLaunchId = launch.id`): `pauseWatch.begin(launch.id);`
2. In `heartbeat()`, immediately after `const reply = await client.v2Heartbeat(...)`:
   `pauseWatch.observe(reply);` — `observe` kills the agent CLI process tree as soon as the
   reply has `launchHeld === false` and is idempotent per launch.
3. Before starting the run: if `pauseWatch.isPaused(launch.id)` skip `runV2Launch` and use
   `result = pausedResult({})`.
4. Export/push gates already skip when `hb?.launchHeld !== true`; additionally, if
   `pauseWatch.isPaused(launch.id)` set `result = pausedResult(result)` and never call
   `commitAndPushBranch`.
5. In the `finally` block, skip `cleanupWorktree` while `pauseWatch.isPaused(launch.id)` is true
   so the worktree and local commits stay for resume, then call `pauseWatch.end(launch.id)`.

`test/ws1-pause/fixtures/pause-worker.mjs` shows the same hooks applied to the real
`runV2Launch` runner, and `test/ws1-pause/pause-e2e.test.mjs` runs it against the real router.
