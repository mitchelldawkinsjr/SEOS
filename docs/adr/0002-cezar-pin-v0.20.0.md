# ADR 0002 — Cezar pin lock (v0.20.0)

## Status

Accepted — 2026-12-01

## Decision

Pin **Cezar** to:

| Field | Value |
|---|---|
| npm package | `cezar-run@0.20.0` |
| GitHub release | https://github.com/open-mercato/cezar/releases/tag/v0.20.0 |
| Tag commit (annotated ref target) | `2e6b2fd53c779f03d99cb81ffe0c579a53102ae3` |
| Public API | HTTP `/api/v1/*` (see Cezar `docs/reference.md` @ v0.20.0) |
| License | MIT |

SEOS talks to Cezar only through this pin. No guessed private filesystem APIs.

## Runtime posture

- Private dry cockpit (`cezar-run@0.20.0`, `CEZ_DRY_RUN=1`) is deployed beside SEOS V2 on the compose network / loopback `:4321`.
- Sandbox default remains `SEOS_V2_MODE=opencode` until `modeFlipReady` (matrix API GO **and** non-dry cockpit).
- Correlation idempotency/lookup is **SEOS-owned** via durable ledger (`CEZAR_CORRELATION_STORE`); upstream v0.20.0 does not index `correlationId`.
- When `CEZAR_BASE_URL` is set, `@seos/adapter-cezar` may call the pinned `/api/v1` surface; otherwise it fails closed.
- Cezar cockpit must stay private (loopback / Tailscale). SEOS perimeter auth is unchanged.

## Consequences

- Capability registry `cezar/*` is `pinned`; live dry cockpit probed (`matrixApiGo`).
- Follow-up for mode flip: set `CEZ_DRY_RUN=0` with authenticated agent CLIs, re-run `npm run probe:cezar`, then flip `SEOS_V2_MODE=cezar` only if `modeFlipReady: true`.
