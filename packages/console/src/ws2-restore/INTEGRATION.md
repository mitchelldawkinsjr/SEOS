# WS2 — Restore cancelled streams

## Control plane (wired)

- Operation: `restoreWorkstream` / `restoreWorkstreamForStore` in `packages/control-plane/src/v2/routes.mjs` (it lives there because the control-plane image does not ship `packages/console`).
- Route: `POST /v1/workstreams/:id/restore` with body `{ reason }`.
- Errors: `403 E08` for non-owners, `400` for a missing or blank reason, `404` for unknown or cross-tenant ids, `409` for any state other than `cancelled` (including duplicate or concurrent restores).

### Owner identity

`CONTROL_PLANE_TOKEN` is shared with workers and the agents they spawn, so it cannot prove the owner. Restore needs the owner credential:

- Choose a long random owner token (`openssl rand -hex 32`, different from `CONTROL_PLANE_TOKEN`) and set only its SHA-256 on the control plane: `SEOS_OWNER_TOKEN_SHA256=$(printf %s "$TOKEN" | shasum -a 256 | cut -d' ' -f1)`. Agents launched on the same host can read the server's environment (`/proc/<pid>/environ`), so the token itself never goes there. `server.mjs` hashes the presented token, compares digests, accepts the owner token for every route and passes `principal: "owner"` to the router only for it.
- Any other caller, including the worker token or open mode, is `principal: "agent"` and gets `403 E08` from restore, whatever `actor` the body claims. The audit row records the authenticated principal (`owner`), not the body's `actor`.
- If `SEOS_OWNER_TOKEN_SHA256` is not set, restore over HTTP is refused (fail closed).
- Limit: with `SEOS_V2_EXECUTION=local`, agents run as the same OS user as the server. The API refuses them, but the OS does not stop them writing the SQLite file directly. Keep `SEOS_V2_EXECUTION=remote` (the `docker-compose.v2.yml` default) where agents are not trusted.

## Console (wired)

`RestoreButton` is mounted in the Ops cell of `pages/EpicWorkspace.tsx` and renders only for `cancelled` streams. It prompts for a reason, posts to the route with the console bearer token, and reloads the timeline and workstreams so `Resume` appears. **The console token must be the owner token (the one whose SHA-256 is in `SEOS_OWNER_TOKEN_SHA256`) for Restore to succeed.**

Full M1 path and CI wiring map: [docs/M1-WIRING.md](../../../../docs/M1-WIRING.md).
