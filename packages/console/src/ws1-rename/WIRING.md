# WS1 — Portfolio to Epics rename wiring

This folder owns the tested naming contract for WS1:
`packages/console/src/ws1-rename/index.js` (with `index.d.ts`).
The wiring stream links these values into shared files and enables the
skipped AC-001 console/API acceptance tests.

Already present in the shared console files and needing no edit:

- `packages/console/src/App.tsx` renders `epics` with `EpicsPage` and redirects
  `portfolio` with `<Navigate to="/epics" replace />`. Keep the
  `Navigate` element directly on the route; the acceptance test inspects its
  `to` and `replace` props.
- `packages/console/src/components/Shell.tsx` labels `/epics` as `Epics` in
  both the primary and mobile navigation.

Required shared edits:

1. `packages/console/src/pages/Epics.tsx` — the page kicker still renders the
   visible path `/v1/portfolio`, which makes the page copy fail the "no page
   still says Portfolio" check. Import `EPICS_SUMMARY_PATH` from
   `../ws1-rename/index.js` and render it:

   ```tsx
   <span className="path">{EPICS_SUMMARY_PATH}</span>
   ```

2. `packages/console/src/api/client.ts` — `getEpicsOverview()` still calls the
   legacy endpoint. Import `EPICS_SUMMARY_PATH` from `../ws1-rename/index.js`
   and request the canonical summary path:

   ```ts
   const res = await request<unknown>(EPICS_SUMMARY_PATH);
   ```

3. `packages/control-plane/src/v2/routes.mjs` — serve `/v1/epics-summary` and
   keep `/v1/portfolio` as an equal alias returning the same payload:

   ```js
   if (
     req.method === "GET" &&
     (pathname === "/v1/epics-summary" || pathname === "/v1/portfolio")
   ) {
     return send(res, 200, store.getPortfolio());
   }
   ```

   Authentication stays in `packages/control-plane/src/server.mjs`, so both
   paths refuse missing/wrong tokens with 401 before reaching the router.

4. `packages/console/test/fixtures/m1-console-fixture.mjs` — once the client
   calls `/v1/epics-summary`, teach `resolveFixtureRequest` to answer that path
   with the same body as `/v1/portfolio` (keep the legacy route too):

   ```js
   if (path === "/v1/epics-summary") {
     return { status: 200, body: clone(responses["/v1/portfolio"]) };
   }
   ```

5. Enable the acceptance tests this slice satisfies (outside WS1 scope globs):
   - `packages/console/test/m1/ac-001-console.test.mjs`: remove `test.skip` from
     both AC-001 cases.
   - `packages/console/test/m1/ac-001-api.test.mjs`: remove `test.skip` from the
     `/v1/epics-summary` + `/v1/portfolio` alias case.

   Do not weaken any assertion. The browser row test
   (`ac-001-epic-rows.test.mjs`) also depends on WS2's one-row-per-epic list.

## Slice tests

From `packages/console`:

```sh
node --test test/ws1-rename/*.test.mjs
```
