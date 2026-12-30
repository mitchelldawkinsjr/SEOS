# WS2 scope-gap card wiring

This folder owns the WS2 scope-gap card implementation; the wiring stream links
it into shared files.

## Control plane (`packages/control-plane`)

1. In `src/v2/routes.mjs` (where `installPauseSupport(createV2Store(dbPath))` is
   already called), install scope-card support once on the same store, **after**
   any other `listNeedsYou` decorator (for example WS1's waiting feed):

   ```js
   import { installScopeCardSupport } from "../ws2-scope/index.mjs";
   const store = installScopeCardSupport(installPauseSupport(createV2Store(dbPath)));
   ```

   `installScopeCardSupport(store)` is idempotent and returns the store. It:
   - wraps the existing `store.listNeedsYou()` and preserves every item from it
     (plans, login warnings, WS1 kinds), then decorates each row with
     `reason`, ISO `since`, `ageSeconds`, and the clearing `action`;
   - emits scope-gap cards (`kind: "scope"`, `reason: "scope_gap"`) with
     `scope.current`, `scope.asked` (every named path not already covered, from this
     park and earlier ones; read by `src/v2/scope-request.mjs`), `scope.earlier`,
     `scope.alreadyAllowed`, `scope.parkedBy`,
     `scope.locks` (the other stream's key/id/running state in the same repo),
     and one `action`:
     `{ kind: "widen_and_resume", method: "POST", path: "/v1/workstreams/<id>/scope-decision" }`;
   - adds `awaiting_merge` rows (`kind: "merge"`, `reason: "awaiting_merge"`) and
     proposed-plan rows (`reason: "plan_approval"`, approve action) when the
     wrapped feed does not already include them;
   - overrides `store.scopeDecision`: owner-only, tenant-scoped, validates globs,
     refuses a path locked by another stream with 409/E03 without partial
     writes, refuses to leave a named file out with 409/`scope_gap` and `files`
     unless `inScope: true`, widens then resumes (or grants the fix round after a scope-gap
     review), and writes one `workstream.scope_widen` row to `audit_log` with
     actor, reason and widened paths in the same transaction;
   - overrides `store.transferScope`: owner-only, tenant-scoped, refuses while
     the holder is running with 409/E03, moves the path/scope lock from the
     parked holder to the requester, and writes one `workstream.scope_transfer`
     audit row with reason, glob, requester and holder.

2. Add the WS2 test folder to the test globs (root `package.json` and/or
   `packages/control-plane/package.json`):

   ```text
   packages/control-plane/test/ws2-scope/*.test.mjs
   ```

3. Enable the six skipped WS2 scope-card tests in
   `packages/control-plane/test/v2/m1-waiting-feed-acceptance.test.mjs` (lines
   starting at `"AC-001: a scope-gap card lists..."` through the scope-card
   property test). They pass once `installScopeCardSupport(store)` is wired into
   `createV2Router`; `test/ws2-scope/scope-card-acceptance.test.mjs` runs the
   same assertions against the real router with the installer applied.
