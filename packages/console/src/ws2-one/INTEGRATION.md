# WS2 — One row per epic (slice integration)

This slice provides the Epics table that shows exactly one row per epic with repo,
current milestone, stream counts by state, what is waiting on the owner, and a link to
the epic workspace. The wiring stream mounts it in the Epics page.

## What it reads

`loadEpicRows()` in `epic-rows.js` is read-only and talks to the public HTTP APIs with
the console bearer token from `getApiConfig()`:

- `GET /v1/epics-summary` (falls back to the `/v1/portfolio` alias on 404)
- `GET /v1/workstreams` — counts per epic by stream `state`, exactly as the API reports them
- `GET /v1/needs-you` — owner attention per epic (`plan`, `paused`, `scope`, `review`, `parked`)
- `GET /v1/epics/:id/milestones` — current milestone (`running`, `merged_unaccepted`, `draft`, then next open)

Any 401/403 is surfaced as an error; the loader never renders private data unauthenticated.

## Console wiring

In `packages/console/src/pages/Epics.tsx`, import the slice:

```tsx
import { EpicRows } from "../ws2-one/EpicRows";
```

Replace the existing `<table className="data-table">…</table>` inside the Epics section
(along with the old `<DataState>` wrapper for that table) with:

```tsx
<EpicRows />
```

`EpicRows` renders its own `DataState` loading/error/empty states and the table. Each row
links its title to `/epics/:id`, shows the repo, milestone, `state: count` tokens for
every workstream state, and the needs-you items for that epic. The component imports
`one-row.css`, which keeps real table semantics and wraps cells at phone width (390px)
instead of overflowing the page.

If the page keeps its own epics overview request and filters, use the pure helpers
instead:

```tsx
import { buildEpicRows, loadEpicRows, EpicRowsTable } from "../ws2-one";
```

## Tests

From `packages/console`:

```bash
node --test test/ws2-one/*.test.mjs
```

The slice tests cover the pure view model, the live control-plane HTTP contract
(including auth refusal), SSR markup, and a Playwright desktop/phone pass against a
real control plane. The shared AC-001 acceptance test in `test/m1/ac-001-epic-rows.test.mjs`
also depends on WS1's `/v1/epics-summary` route and removing the `/v1/portfolio` copy
from the Epics page; the wiring stream links those with this component.
