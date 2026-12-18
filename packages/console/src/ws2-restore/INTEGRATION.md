# WS2 — Restore cancelled streams (slice integration)

This slice owns the Restore API operation and the console Restore button. The wiring stream links it from the control-plane router and Epic workspace page.

## Control plane

In `packages/control-plane/src/v2/routes.mjs`:

```js
import { restoreWorkstreamForStore } from "../../../console/src/ws2-restore/restore-api.mjs";
```

Add beside the cancel route:

```js
const restoreMatch = pathname.match(/^\/v1\/workstreams\/([^/]+)\/restore$/);
if (req.method === "POST" && restoreMatch) {
  const body = await readBody(req);
  const result = restoreWorkstreamForStore(
    store,
    decodeURIComponent(restoreMatch[1]),
    body,
  );
  return send(res, 200, result);
}
```

Optional store method: `restoreWorkstream(workstreamId, body) { return restoreWorkstreamForStore(this, workstreamId, body); }`.

The operation throws `{ status, code }`: `403 E08` for agents/stewards, `400` for a missing/blank reason, `404` for unknown or cross-tenant ids, `409` for any state other than `cancelled` (including duplicate/concurrent restores). The router's existing catch block returns those statuses.

## Console

In `packages/console/src/pages/EpicWorkspace.tsx`, the slice root is `packages/console/src/ws2-restore/`:

```tsx
import { RestoreButton } from "../ws2-restore/RestoreButton";
```

Render it in the workstream Ops cell (it renders itself only for `cancelled` streams):

```tsx
<RestoreButton
  workstream={w}
  onRestored={() => Promise.all([timeline.reload(), workstreams.reload()])}
/>
```

The button prompts for a reason, posts `{ actor: "owner", reason }` to `/v1/workstreams/:id/restore` with the console bearer token, and refreshes the row so `Resume` appears. Other workstream states render nothing.
