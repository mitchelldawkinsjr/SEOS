# Agent implementation orders

Use alongside the master spec. Each workstream becomes a separate GitHub child issue. These IDs are local planning identifiers, not existing issue numbers. A1 finalizes ownership paths against actual repo structure; listed paths are proposed. Any change to a shared contract requires a coordinator-approved revision and affected owner review. Implementation agents must not merge or deploy; no repository or provider mutation is authorized by this document alone.

## Coordinator prompt (Sol)

> Read the full approved master spec, existing AGENTS.md/agent guide, parent epic, plan revision and all child issues. You coordinate only: no code, merge, deploy, approval or owner decisions. Verify prerequisites against merged SHA and actual evidence. Reserve non-overlapping scope, identify agent/model and worktree, post concise claim and decision updates to the epic. Direct questions to agents through Cezar inbox if supported. Publish only material handoffs, dependency changes, decisions and evidence to the epic, not every chat. Use unseen event deltas and a persistent session, park when no actionable event, do not poll via LLM. Require explicit owner approval for plan or budget changes. If blocked, post reason and evidence, not invented progress. Never claim an agent worked merely because it was assigned.

## Standard implementation-agent prompt

> You are the assigned SEOS specialist. Read the repository rules, approved plan digest, your work order and scope, relevant shared contracts and prior checkpoint. Verify dependency merge evidence before edits. Claim exactly one issue through the scheduler; record model/harness/account alias and branch. Make bounded changes, add unit/integration/negative tests, run required validation and preserve logs and commit SHA. Use direct Cezar inbox for technical collaboration; publish material decisions, blockers and handoffs to the epic with references and sanitized usage. Keep stable instructions and session, request only relevant context/deltas, checkpoint before switching, compaction or parking. Do not increase budget, start unapproved agents, change scope, edit shared contracts unilaterally, push main, merge or deploy. Open draft PR with exact tests/results and known limitations. Stop or park on dependency/authorization, quota or uncertain runtime state. If telemetry unavailable report unknown. No real model calls in default CI.

## A0 — feasibility and compatibility
- **Scope:** docs/ADR, sandbox scripts only. Pin exact SEOS and Cezar commits/releases, harness versions, license/terms and supported public interfaces. Verify launch correlation/idempotency, get/resume/cancel, native root/child messaging and wake, independent root messaging fallback, event replay/usage (incl cache writes, reasoning, cumulative), session/compaction/warming controls, native fallback, service auth, account/plan eligibility, per-run enforcement and GitHub Projects permissions. Measure exact cold/warm observations only if budget approved. Test sandbox/credentials boundaries. Verify existing SEOS tests and config behavior; document gaps.
- **Deliverables:** capability matrix with verified/unsupported/unknown + evidence, exact upstream request/response examples redacted, pinned versions, license inventory, threat model, go/no-go ADR. No guessed endpoints. If Cezar capability missing, propose supported fallback/mock or blocked mode; don't build a fork by default.
- **Exit:** owner approval of A0 evidence and decisions, E19 baseline known.

## A1 — shared contracts and migration
- **Scope:** packages/execution-contracts, config schemas, docs/ADR, fixtures. Establish typed enums, nullable telemetry, units, error classes, API/events, state transitions, capability matrix, policy version, delivery semantics and ownership. Review companion JSON schemas, extend manifest/usage/checkpoint schemas with semantic invariants. Define SQLite migrations, compatibility flags and reference mock adapters; avoid editing runtime owned by other issues.
- **Exit:** contract version pinned and approved, dependency DAG validated, default legacy behavior unchanged, fixture schema validation and old tests pass.

## A2 — transactional control plane
- **Scope:** packages/control-plane/core and persistence. SQLite WAL, migrations, unique claims, scope locks, fencing, leases, outbox/inbox, receipt dedup, idempotency, reservation transaction hooks, restart reconciliation, audit, authenticated API. Remove sync process assumptions for new mode; fail closed on uncertain launches/cancellations. No direct Cezar internals or routing heuristics.
- **Exit:** E03/E04/E08/E12/E13/E16/E17/E19/E20; 100 concurrent mock claim attempts, restart/replay and backup restore evidence.

## A3 — Cezar runtime adapter
- **Scope:** packages/adapter-cezar and adapter-mock. Map only A0-verified routes/CLI, project selection, start/lookup/stream, send/resume/cancel, workspace/branch/head, artifact/usage event cursors, capability flags. Support session lineage and optional native compaction/warming controls with default OFF. Pin version; mock unsupported/uncertain cases. No duplicate native/SEOS scheduling, no unsupported paid fallback. Cezar owns worktree lifecycle.
- **Exit:** contract suite passes, live sandbox probe with approved budget or explicit degraded mock gate; E12/E13/E25/E34. No hidden fallback.

## A4 — GitHub adapter and project projection
- **Scope:** packages/github-adapter. Scoped GitHub App/auth, signed webhooks and reconciliation, epic plan revisions/sub-issues/dependencies, optional Projects V2 field mapping, comment markers, native human approval verification, PR/CI exact SHA. Personal project reconciliation where required; avoid duplicate triggers with existing workflows. GitHub is durable history, not runtime lock.
- **Exit:** E01/E02/E08/E15/E17/E19 in sandbox/mock, verified scope and unauthorized command negative tests.

## A5 — communication and async wake
- **Scope:** packages/messaging. Native Cezar inbox within supported trees, SEOS durable cross-root delivery only if necessary, dedup/ACK/gaps and wake ownership, material event promotion, public redaction, debounce and park/wake logic. Define deterministic relevance contract for C1; don't build full context composer here.
- **Exit:** E05–E08/E17/E25/E32; replay/echo test, epic survives Cezar archive, direct chat stays private, merge gate unchanged.

## A6 — usage and budget ledger
- **Scope:** packages/economics/ledger, rate cards, quota adapters and import. Normalize inclusive/exclusive/cumulative and missing data, source reconciliation, usage classes, separate billed/estimated/fixed, atomic budget reservation/settlement and native caps. Token Meter only if verified and useful. Historical import no raw export committed. Unknown exposure retained. Test synthetic fixtures.
- **Exit:** E09–E11/E28–E30; precise integer/decimal arithmetic, overlap/dedup and concurrent spending tests. No idle paid calls or automatic paid overflow.

## C1 — Context Intelligence foundations
- **Scope:** packages/context-intelligence/manifests, retrieval, session bindings, checkpoints and delta delivery. Compose from existing Context Engine (preserve legacy output), deterministic ordering/digests, source refs and scoped retrieval, session lifecycle and compatibility, safe checkpoint, evidence and ACK cursor. A5 supplies durable messaging; A3 provides adapter primitives. Do not replace Cezar inbox or manage provider KV caches.
- **Exit:** E21–E25/E27/E31/E34/E38. Cold rehydration exact SHA/plan, no full epic replay or cross-tenant dedup, mandatory constraints never dropped, deterministic digest tests.

## C2 — cache economics and lifecycle policy
- **Scope:** packages/context-intelligence/policy and economics/cache-routing. Candidate eligibility, warm/cold forecast, context overhead, cache-aware hysteresis, usage coverage, compaction threshold, optional warming experiment (default disabled, never parked), scenario engine and route explanations. A6 owns ledger; A7 owns scheduler transaction. Use illustrative rate fixtures; A0 capability registry is authoritative. No optimistic hard budget from predicted hit.
- **Exit:** E26–E36/E38 with mocks; compare forecast vs actual coverage. Warming negative cases, cold reserve, missing quota, drift and unsupported controls. Pilot E37 later; not a guaranteed savings claim.

## A7 — dependency-aware orchestration
- **Scope:** packages/core/scheduler. Integrate approved plan DAG, scope, claims, policy, C2 ranking, budget and wake events; worker capacity, retries and routing. Exactly one scheduling authority. Coordinator LLM called only for material reasoning; deterministic reconciliation. Optional project changes request scheduling, never bypass approvals.
- **Exit:** E01–E04/E09/E10/E12/E13/E24–E27/E30/E32/E34; multi-agent mock epic, quota reset, pause/cancel/resume and recovery.

## A8 — engineering validation and knowledge
- **Scope:** validation/review, knowledge engine and evidence. Independent exact SHA review, required tests, diff scope checks, draft PR identity, merge by human only, acceptance/lessons and versioned rules; invalidate reviews on new commit. Test log artifact with bounded excerpt. No production deploy.
- **Exit:** E14–E16/E22/E23/E31; accepted workstream metrics and evidence survive session loss.

## A9 — standalone Command Center
- **Scope:** packages/console. Build against A1 mocks first, then wire A5–A8/C1/C2. Portfolio, epic timeline, roster/inbox, workstream, model economics, context metrics/scenarios/session/manifest, approvals/admin. Expose freshness/unknown, access control, real backend mutations and Cezar/GitHub links. No duplicate IDE/project tracker, no fabricated progress. Accessible responsive UI.
- **Exit:** E18/E29/E35/E36; Playwright mock and integrated runs, accessibility/permission tests; screenshot artifacts in PR.

## A10 — packaging, security and pilot
- **Scope:** Docker Compose, installer, CLI/docs, secure deployment, backups, version pins, restore/rollback, sandbox onboarding and test harness. Default mock/no spend, existing legacy path opt-in compatibility, no public unauthenticated Cezar API. Verify constraints and owner approval before any paid live trial. Run matched task pilot and measure outcome quality, tokens and cost.
- **Exit:** E01–E38 required as applicable; actual upstream capability matrix and degraded modes, fresh VPS test, restore drill, owner approval. E37 evidence with sample size, failures and uncertainty. Publish limitations; no unsupported claims.

## Epic comment template

```
[SEOS] <CLAIM | BLOCKER | DECISION | HANDOFF | READY_FOR_REVIEW | COMPLETED>
Workstream / role / agent: ...
Approved plan digest / branch / head SHA: ...
Model/harness and usage coverage: ...
Material change or decision: ...
Dependency impact / next action / required human approval: ...
Evidence: issue, PR, CI, checkpoint refs
<!-- seos:event:<event-id> -->
```
Only trusted bridge inserts event marker and performs state transition; text generated by an agent is not proof of approval. If publication fails, queue and reconcile. Never log raw tokens or secrets in epic. Record run spend only if allowed by repo visibility policy.
