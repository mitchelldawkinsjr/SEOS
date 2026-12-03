# Cezar pin / readiness checklist

## Pin (locked — ADR 0002)

- [x] Exact Cezar version / commit / release URL recorded — `cezar-run@0.20.0` / `2e6b2fd53c779f03d99cb81ffe0c579a53102ae3` / [release](https://github.com/open-mercato/cezar/releases/tag/v0.20.0)
- [x] License/terms reviewed — MIT; no private-internals dependency in SEOS adapter
- [x] Public API surface documented — `/api/v1` health, runs CRUD, cancel/messages/continue (see pin docs)
- [x] Redacted request/response examples — `docs/specs/seos-v2/fixtures/cezar/`

OpenCode remains the **active** sandbox runtime (`SEOS_V2_MODE=opencode`) while the cockpit is `CEZ_DRY_RUN=1`.

## Capability matrix probes (live cockpit)

Private dry-run cockpit on the VPS compose network / loopback `:4321`. Probe: `npm run probe:cezar` → `fixtures/cezar/matrix-probe-result.json`.

| Capability | Probe | Pass criteria | Status |
|---|---|---|---|
| Idempotent start (SEOS) | Same correlation twice + restart ledger | One runRef; second reused | pass (durable ledger) |
| Lookup by correlation (SEOS) | New adapter instance + missing id | Found / E12 fail-closed | pass |
| Idempotent start (upstream) | Raw POST same correlationId | One run | **known limitation** (v0.20.0) |
| Cancel | Cancel run | Terminal `cancelled` | pass |
| Usage breakdown | Short dry run | Token/cost or explicit cache unknown | pass |
| Native inbox / message | POST messages | `delivered` | pass |
| Compaction / warming | Config | Warming OFF | pass |
| Auth / sandbox | Boundary | Internal + loopback only | pass |
| Worktree ownership | Start | worktree/branch/status present | pass |
| Non-dry cockpit | `CEZ_DRY_RUN` | `0` for mode flip | set via deploy `CEZ_DRY_RUN=0` |
| Terminal UI | `CEZ_TERMINAL` | `1` for live session feel | set via deploy `CEZ_TERMINAL=1` |
| Agent CLIs in cockpit image | Dockerfile | opencode + claude + codex + auth mounts | required when non-dry |

**matrixApiGo:** yes when SEOS-owned probes pass.  
**modeFlipReady / matrixGo:** only when `matrixApiGo` **and** `CEZ_DRY_RUN=0`. Keep `opencode` until then.

## SEOS integration steps

1. [x] `@seos/adapter-cezar` pinned client (`task` + `workflow` + durable correlation store)
2. [x] Capability registry records pin
3. [x] Private cockpit deployed (`seos-v2-cezar`; non-dry when `CEZ_DRY_RUN=0`)
4. [x] Matrix probe script + artifact
5. [x] ADR 0002 pin SHA
6. [ ] Flip `SEOS_V2_MODE=cezar` only after `modeFlipReady: true` (prefer `SEOS_V2_EXECUTION=local`)
7. [x] Console **Cezar** deep link (Runtime / Epic) → `http://127.0.0.1:4321/p/repo/` via SSH tunnel
8. [ ] Authorize providers in cockpit UI (Claude Settings → Agents → Providers; OpenCode privacy/training allow if using Go)
9. [ ] Re-probe until `modeFlipReady: true`, then deploy `SEOS_V2_MODE=cezar SEOS_V2_EXECUTION=local`

## Open the cockpit UI

```bash
ssh -L 4321:127.0.0.1:4321 -i ~/.ssh/github_actions_deploy root@82.25.91.63
# then open http://127.0.0.1:4321/p/repo/
```

Latest non-dry probe (2026-12-02): cockpit `CEZ_DRY_RUN=0` + terminal on; starts with OpenCode runner but live agent turns need provider auth / OpenCode privacy toggle before `modeFlipReady`.
