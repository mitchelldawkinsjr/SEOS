# Changelog

## Unreleased

- **ChatGPT Plus fallback**: a spent ChatGPT Plus usage limit now parks the workstream (`rate_limited`) instead of relaunching it in a loop; the Codex adapter reads only stderr and JSON error events (never agent messages or the failed command line), and a run that completed its turn is never treated as limited. `SEOS_V2_CODEX_FALLBACK=claude|opencode` moves every GPT-6.2 Sol / Astra role, including stand-ins routed to Sol by the other fallbacks, to Sonnet 5.5 or GLM 5.3. The deploy script keeps the setting across redeploys.
- **OpenCode Go fallback**: a spent OpenCode Go allowance now parks the workstream (`rate_limited`) instead of retrying. `SEOS_V2_OPENCODE_FALLBACK=codex|claude` moves every GLM 5.3 / DeepSeek Flash role to GPT-6.2 Sol or Sonnet 5.5, and escalation never routes back to the spent provider. The deploy script now keeps both fallback settings across redeploys.
- **Runtime rule + post-merge fix rate**: a runtime stream must add code under `bans.json` `runtime.paths` (or its own scope) outside docs, contracts, fixtures and tests, which blocks contract-only PRs for work that must run. Workers also measure the **post-merge fix rate**: a fix touching a merged SEOS PR's files within 14 days.
- **Verification first**: milestones with acceptance criteria and runtime work get a Verification-author stream (GLM 5.3) after the scaffold and before every slice. It writes AC-named tests (skipped until enabled) and property-based tests for pure rules, and writes no feature code. Slices enable those tests. New matrix row, `verification` usage class, and a **verification token share** tile.
- **Proof artifacts (review the proof, not the diff)**: `verify.json` command `artifacts`; `.seos/feature-map.json` drives a headless-browser proof for runtime streams (screenshots; HTTP/console/page errors and missing text are defects). Proof is published to `seos-proof/<branch>` (never the PR branch), shown in the PR body, recorded on the verification event, and linked first in reviewer prompts. Acceptance lines carry `FT-…` feature ids.
- **Repository policy gate + revert rate**: the No-LLM gate now enforces `.seos/bans.json` (banned patterns, import boundaries, workaround comments) and `.seos/deprecated.json` (no new references), on added lines only, read from the base branch. CI runs the same check (`scripts/check-policy.mjs`). SEOS ships its own `verify.json` + package-boundary bans. Workers scan base-branch history for reverted PRs; the panel's headline tile is **revert rate** (unknown until the first scan).
- **Efficiency slice 2 (P4/P5/P6/P8, gate-proven acceptance, CI)**: see `docs/specs/seos-v2/EFFICIENCY.md`.
  - **Acceptance by evidence:** `` Acceptance: … (verify: `cmd`) `` puts the command in the approved plan; the worker gate runs it; a merged stream whose gate passed the criterion counts as accepted without a manual tick.
  - **P4 session resume:** fix-ups continue the provider session that wrote the code (same model, same worker), sending only the delta; otherwise cold with the full prompt. Session reuse is now measured.
  - **P5 escalation:** 2 defects or a repeated blocking finding → next model up (DeepSeek Flash → GLM 5.3 → Sonnet 5.5); 4 defects park for a human. Environment failures never escalate.
  - **P6:** per-launch context manifest (lessons / stable task / delta) with digests.
  - **P8 (fix the code, not the prompt):** reviewers tag blocking findings with `check_hint`. A check raised on 2+ streams becomes a proposal; approving it drafts a plan that adds the check to the repo (bans, verify command, type, test), never prompt text. Prose rules are a capped last resort (5). Owner-only, idempotent decisions; panel shows kind + drafted check plan.
  - **CI:** GitHub Actions runs `npm test`, `npm run test:v2` and the console type-check on every PR.
- **Efficiency slice 1 (P1/P2/P3/P7 + matrix)**: see `docs/specs/seos-v2/EFFICIENCY.md`.
  - **No-LLM verification gate:** workers run the repo's `.seos/verify.json` (read from the base branch) after an implementer run. Minimal env, no credentials. A failure gets one fix pass in the same attempt; if it still fails, the branch is pushed with no PR and no reviewer, and the next attempt gets a `FIXUP` with the failing output. Environment failures park for a human. One `verification` event per launch with SHA and exit codes. No profile = unchanged behavior.
  - **Structured reviews:** `review-result.schema.json` (reviewed commit, per-criterion status, stable `F-nnn` findings, non-blocking suggestions). Invalid results are never approvals; suggestions never block; re-reviews keep finding ids. The legacy format is still accepted.
  - **Contracts:** `acceptance-contract.schema.json` + `validateAcceptanceContract` / `acceptanceContractDigest`; checkpoint gains optional P4 recovery fields (`completedCriteria`, `remainingCriteria`, `openFindings`, `resumeStrategy`, …).
  - **Matrix:** routine reviewer → GPT-6.2 Sol (default), complex reviewer → Sonnet 5.5 (acceptance owners and scaffolds), routine implementation → DeepSeek Flash (doc/contract streams), plus explicit No-LLM verification runner and dispatch engine and a learning-analyst role. Owner policy and the Economics owner-matrix table are updated.
  - **Engineering intelligence panel** (Economics) + `GET /v1/intelligence`: first-pass acceptance, attempts/workstream, repeated-blocker rate, gate compliance, cache hit rate, repeat reasons, accepted per $100 API-eq. Computed from recorded events; unknown is shown as unknown, never 0.
- **Build epics build (planner scoping fix):** seeding no longer hard-codes per-repo scope or scopes every bullet as `src/<slug>` + `tests/<slug>-check.mjs` + `docs/contracts/<SLUG>.md` (the shape that let 360web-lead-engine V2 close ~30 streams with no running app). Runtime roots come from the epic (`Scope: apps/api/**, …` line, else the `apps/x` paths it names); once declared, bullets default to runtime work, and doc-only streams must say so (Define/Document/Evaluate…, or a contracts/design milestone). A build milestone with nowhere to put code is refused before approval (`E_NO_RUNTIME_SCOPE`).
- **Parallel app slices:** runtime bullets get `<app>/src/<slug>/**` + `<app>/test/<slug>/**` and run in parallel after one scaffold stream per new app (skipped once an earlier milestone's approved plan scaffolded it); the wiring stream owns manifests, routers, config and migrations. Bare containers (`apps/**`) cannot be sliced, so their streams run in order.
- **Acceptance gates the milestone:** `Acceptance:` lines become `AC-nnn` blocking criteria in the plan (and its digest), owned by the milestone's last implementer. A milestone is `done` (and rolls forward) only when every PR is merged **and** the owner has ticked every Acceptance line; otherwise it shows **Merged, not accepted**.
- **Prompts:** the implementer prompt no longer says "Prefer docs/contracts/fixtures over speculative code"; runtime streams must ship running code with evidence, and reviewers `request_changes` on contract-only PRs for runtime work or missing acceptance evidence.
- **Auto-merge control on Status:** Turn auto-merge on/off sits in Control plane status hero actions next to Review approvals / Open portfolio (removed from Economics).
- **API-eq rate card refreshed:** Economics estimates use current posted list $/MTok for Opus/Sonnet 5.5, GPT-6.2 Astra/Sol, Codex, GLM-5.3, and DeepSeek Flash (still estimates, not cash).
- **Codex Mac auth 401 fix:** `@seos/adapter-codex` no longer sets `CODEX_HOME=$HOME` (misses `~/.codex/auth.json` → Responses API `401 Missing bearer`). Defaults to `$HOME/.codex` unless `CODEX_HOME` is already set (Docker mount path unchanged).
- **Reviewer fallback:** `SEOS_V2_REVIEWER_FALLBACK=codex` (aliases `sol`/`chatgpt`) routes reviewers to **GPT-6.2 Sol** via Codex when Claude Pro's window is exhausted; `opencode`/`glm` still available as a secondary stand-in. Unset restores Sonnet. Same `.seos/review.json` contract.
- **Claude Pro rate-limit handling:** adapter maps Claude Code JSON `You've hit your 5-hour limit…` (often hidden behind bare `exited 1`) to `rate_limited`; streaming runner tees/surfaces that text; CP parks the workstream `waiting_quota` on `rate_limited` so AT-style retry storms stop until resume.
- **Runtime attach stream:** Mac workers tee OpenCode/Claude/Codex stdout lines to CP (`POST /v1/workers/v2/launches/:id/events`); Console Runtime **Attach** panel polls `GET /v1/remote-launches/:id/events` (ring buffer, migration `007_remote_launch_stream`). Keeps runs on the Mac fleet — not Cezar.
- **PR change narratives:** draft PR bodies + work-thread comments include Summary / What changed / Tests / Commits from branch diff (test/coverage detection); reused PRs get body refresh via `gh pr edit`.
- **Console PWA + Stitch refresh:** Command Center is installable (`manifest.webmanifest` + offline shell SW); mobile bottom nav; Economics owner-matrix panel (Sol ~75% / Astra ~25%, role→model table); Epic Workspace human-gate row emphasis. Stitch project `SEOS Command Center Redesign` screens regenerated (Epic Workspace, Economics, mobile Status).
- **Architect model split:** plain `architect` → **GPT-6.2 Sol** (~75%); `complex-architect` → **GPT-6.2 Astra** (~25%, explicit role only — greenfield spec, multi-agent contracts, security/multi-tenant, stack decisions, failed-architecture recovery). Owner policy + Codex catalog + `mapRoleToMatrixIntent` / `pickHarness` updated; no auto-classify / no hard quota.
- **GitHub model tags:** claim comments, draft PR bodies/handoffs, and review comments include `Model: …` plus `seos:model:…` from intent label/provider (or actual result.model when known).
- **Scheduler fairness:** rank ready streams by workstream key (F before H); cool down streams with 2+ recent remote launch failures so one timeout loop cannot starve siblings sharing scope locks; OpenCode timeout errors report clearly; worker default timeout 20m; launch prompts keep a short epic excerpt.
- **GitHub team workplace + Mn loop:** milestone-aware plan seed (next incomplete `Mn`, non-colliding keys, paired reviewers); console **Propose next milestone**; on approve create child issues + L&O #2-style hub table; Mac worker draft PRs (`seos:workstream:…`) + hub/child comments; review pass marks PR ready-for-review + `seos:review-ok`; merge unlocks DAG; milestone complete auto-proposes next Mn (`SEOS_V2_MILESTONE_AUTO_APPROVE=1` default).
- **Worker HTTP resilience:** Mac worker control-plane client retries transient `fetch failed`/5xx on heartbeat/claim/complete; doctor `execution_target` only fails on *stale* claimed launches (unhealthy worker or >30m), not healthy in-flight work.
- **Cezar non-dry path:** cockpit image installs OpenCode/Claude/Codex + auth mounts; `CEZ_DRY_RUN=0` / `CEZ_TERMINAL=1` deploy knobs; Console **Cezar** deep link (SSH tunnel to VPS `:4321`). Mode flip still gated on `modeFlipReady`.
- **Runtime model identity:** worker cards + launch queue show matrix **selected** model from intent (`label`/`provider`) and bound **actual** model from result when known.
- **Stale remote-claim reclaim:** abandoned `claimed` launches (dead/stuck Mac worker) fail closed back to `ready` via `reclaimStaleRemoteLaunches` on each remote tick + `POST /v1/remote-launches/reclaim`.
- **Dropped It (itcan.do) bridge:** Command Center is the operator UI; removed `@seos/it-bridge`, console **Open in It** links, and Mac worker `it-handoff.json` writes.
- **Terminal attempt completion:** fire-and-forget CLI runs (`state=terminal`) mark workstream `completed`, release lease, unlock dependents — fixes streams stuck `running` after Mac/OpenCode finish.
- **Runtime visualizers:** `/runtime` board (auto-tick pulse, workers, remote launch queue, doctor) + epic **Execution map** DAG with live “now active” strip; `GET /v1/remote-launches`.
- **V2 remote Mac worker:** `SEOS_V2_EXECUTION=remote` (VPS default) queues launches for an attached worker; Mac runs OpenCode/Claude/Codex against local repo checkouts (`SEOS_WORKER_REPOS`); `/v1/workers/v2/*` + `scripts/start-mac-worker-v2.sh`. VPS keeps auto-tick/store; no healthy worker → defer (fail-closed).
- **Scheduler auto-tick:** control plane runs `/v1/scheduler/tick` on a loop by default (`SEOS_V2_SCHEDULER_AUTO=1`, `SEOS_V2_SCHEDULER_INTERVAL_MS=15000`); `GET /v1/scheduler/status` + console posture; set `AUTO=0` to disable.
- **Scheduler tick UX:** posture strip (ready/active/blocked), explained idle-tick notes, per-workstream execution column (model/attempt/holder/session), launch timeline event; tick button label shows ready count.
- **Scheduler tick in console:** Epic workspace “Run scheduler tick” + auto-tick after plan approve so `ready` workstreams do not sit idle without a Start control.
- **Plan seeding:** `POST /v1/epics/:id/plan` with empty body (or `{ milestone }`) seeds the next incomplete milestone DAG from `epic.objective` (repo-scoped globs); approve still required unless milestone auto-approve is on for roll-forward.
- **Wire any repo for V2:** `scripts/wire-seos-v2-repo.sh` / `npm run repo:wire:v2 -- owner/repo` (labels, ingest workflow, secrets, webhook; optional `--issue N`).
- **Command Center posture fix:** drop false `mock / no-spend` when runtime is live; banner now shows `opencode live` with `SUBSCRIPTIONS: LIVE · BEDROCK/METERED: OFF`.
- **Command Center redesign (Stitch):** apply Obsidian Precision design system — Schibsted Grotesk / Commissioner / Source Code Pro, tonal dark surfaces, sticky command bar + spend posture strip, Status as operator control plane (no marketing hero).
- **A4 GitHub Projects projection:** reuse user Project [SEOS V2 #3](https://github.com/users/mitchelldawkinsjr/projects/3); SEOS Gate / Priority / Role / Approval / Risk / Model / Budget / SEOS Job fields; `GET/POST /v1/github/project*` sync + Ready-as-schedule-only reconcile; doctor `github_project` check. Board never authorizes plan/spend.
- **Owner matrix subscriptions wired:** A10 approved 2026-12-01; runtime mode `opencode` now routes by role across OpenCode Go, Claude Pro (`@seos/adapter-claude` + Claude Code CLI), and ChatGPT Plus/Codex (`@seos/adapter-codex`, fail-closed until `codex` CLI). Doctor checks `claude_pro` / `chatgpt_plus_codex`. Bedrock/Ergo still OFF.
- **V2 live path (non-Bedrock):** OpenCode LIVE + Go auth on VPS; GitHub HMAC webhook + token publish; private Cezar dry cockpit (`cezar-run@0.20.0`) with matrix probe (`matrixGo: false` — mode stays `opencode`); E37 OpenCode Go matched-pair evidence; `verify:v2` green. Bedrock/Ergo still OFF.
- **V2 live-path scaffolding:** OpenCode Go runtime + `pilot:v2:opencode`; sandbox ingest workflow synced to `seos-v2-sandbox`; `DEPLOY-V2.md` + `deploy-v2-control-plane.sh`; Cezar pin checklist; Bedrock/Ergo still OFF.
- **SEOS V2 mock-first launch:** approved build pack under `docs/specs/seos-v2/`; A0 ADR `docs/adr/0001-seos-v2-a0-feasibility.md`; packages `execution-contracts`, `adapter-mock`, `adapter-cezar` (stub), `github-adapter` (mock), `economics`, `context-intelligence`, `messaging`, `core`, `validation`, `console`; control-plane SQLite WAL v2 API (portfolio, epics, plan/approve, claims, handoffs, outbox, approvals, context, doctor, scheduler tick) with CORS; Command Center Context surface (E36); `npm run verify:v2` gates E01–E36/E38 + E37 dry-run (no spend). Legacy cursor-only path unchanged (`SEOS_V2_ENABLED=0` to disable v2 routes). Live Cezar pin and paid E37 remain owner-gated.
- **CLI is now installable via `npx @mitchdawkinsjr/seos init`.** The `@mitchdawkinsjr/seos` package is self-contained: it bundles `workflows/`, `context/`, and the `packages/dispatch/` runtime scripts into `packages/cli/assets/` at publish time. `seos.mjs` resolves assets relative to itself (installed package) with a fallback to the monorepo root (dev clone), so `npx @mitchdawkinsjr/seos init` works in any repo without cloning SEOS. The bin name is `seos`. Added `scripts/sync-cli-bundle.mjs` (run via `npm run bundle` and the `prepublishOnly` hook), gitignored `packages/cli/assets/`, a validate check, and bumped to `0.3.0`. Published as a scoped package (`@mitchdawkinsjr/seos`) with `--access=public` because npm rejected the unscoped `seos` name as too similar to existing packages.

- **Local-first runtime (Phase 1):**
  - VPS control plane (`packages/control-plane`) — job queue, Mac worker heartbeats, Cursor fallback/stub.
  - Mac worker scaffold (`packages/mac-worker`) — one-job-at-a-time heartbeat/claim/result loop.
  - Implement router (`route-implement.mjs`) — `cursor-only` (default) or `local-first` via control plane.
  - Preserve-work Cursor handoff (`build-cursor-handoff.mjs`); `dispatchCursorAgent({ startingRef })` for escalation.
  - `seos.yml` `agents.implementation` + `controlPlane.url`; deploy helper `scripts/deploy-control-plane.sh` → `/opt/apps/seos`.
  - Docs: [Local-First Runtime](docs/02-architecture/LOCAL_FIRST_RUNTIME.md).
- **Drop-in pipeline automation (Fasted-grade Tier 1):**
  - Context Engine: `compose-context.mjs`, `agent-manifest.json`, `AGENT.md` / `agent-rules/` / `agent-overrides/`, `npm run agent:compose` + `--check` drift gate.
  - Knowledge skeleton: `.github/agent-knowledge/` (README + TEMPLATE).
  - Auto-triage on issue open (`issue-auto-triage.yml`) with opt-out labels `no-agent` / `agent-manual` and `[no-agent]` in title/body.
  - Auto-ready after spec (disable with `AGENT_AUTO_READY_ENABLED=false` or `agent-manual`).
  - Workflow chaining + per-issue concurrency (bot-added labels do not trigger other workflows).
  - Shared scripts: `generate-issue-spec.sh`, `run-issue-implement.sh`.
  - `seos.yml` `automation:` + opt-out `labels:`; CLI creates all pipeline labels.
- Rename: **issue-bench → SEOS** (Software Engineering Operating System).
  - Repo moved to `github.com/mitchelldawkinsjr/SEOS`.
  - Packages renamed: `issue-bench` → `seos`, `@issue-bench/dispatch` → `@seos/dispatch`; CLI is now `npx @mitchdawkinsjr/seos init` (bin `seos`).
  - Config file `.github/issue-bench.yml` → `.github/seos.yml`. The legacy filename is still read for backward compatibility.
- SEOS documentation foundation: operating model as a Software Engineering Operating System.
  - `docs/00-vision`, `docs/01-concepts`, `docs/02-architecture`, `docs/03-agents`, `docs/06-case-studies/FASTED.md`.
  - Agent role contracts; Mermaid sources in `docs/assets`.

## 0.2.0 — 2026-06-27

- Monorepo: `template/`, `packages/dispatch`, `packages/cli`, `workflows/`, `context/`
- `@issue-bench/dispatch` with optional `.github/issue-bench.yml` config
- `npx issue-bench init` CLI with vite-react, nextjs, generic presets
- Tier 2 recipes documented (CI gates, PR review bots) — reference Fasted

## 0.1.0 — 2026-06-27

- Initial template: issue-spec + issue-implement workflows
- Generic ai-spec and ai-implement context templates
