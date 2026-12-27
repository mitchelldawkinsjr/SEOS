# WS1 waiting-feed and scope-card wiring

This folder owns the server implementation of the waiting-on-owner feed and the
scope-gap card actions. The wiring stream links it into shared files.

## Control plane (`packages/control-plane`)

1. In `src/v2/routes.mjs`, install the WS1 support on the v2 store right after
   `installPauseSupport` so the existing routes use it:

   ```js
   import { installWaitingSupport } from "../ws1-server/index.mjs";

   const store = installWaitingSupport(installPauseSupport(createV2Store(dbPath)));
   ```

   This overrides `store.listNeedsYou`, `store.scopeDecision` and
   `store.transferScope` on the returned store. The existing routes already
   reach these methods:

   - `GET /v1/needs-you` → `store.listNeedsYou()` (returns `{ items, count, asOf }`)
   - `POST /v1/workstreams/:id/scope-decision` → `store.scopeDecision(id, body)`
   - `POST /v1/workstreams/:id/scope/transfer` → `store.transferScope(id, body)`

   The feed now includes `awaiting_merge` streams (`kind: "merge"`,
   `reason: "awaiting_merge"`, action `/merged`), every waiting stream carries
   `reason`, `summary`, `since`, `ageSeconds` and `action`, and unapproved plans
   carry `reason: "plan_approval"` with the `/approve` action. Scope decisions
   write an `audit_log` row (`workstream.scope_decision`) with the owner, reason,
   stream id and added paths in the same transaction; shares write
   `workstream.scope_share`. Both are owner-only (403/E08) and tenant-scoped
   (404 for another org's id).

2. Add the WS1 test folder to the test globs (root `package.json` and/or
   `packages/control-plane/package.json`):

   ```text
   packages/control-plane/test/ws1-server/*.test.mjs
   ```

3. Enable the AC-001 tests in
   `packages/control-plane/test/v2/m1-waiting-feed-acceptance.test.mjs` (remove
   `.skip` from the seven `test.skip` cases; the oracle self-check already
   runs).

The console's `NeedsYouItem` type / page can also add the new `merge` kind and
render `item.action`; that UI work belongs to the console stream.
