# SEOS 2.0 — Asynchronous Engineering Operating System

**Master product and implementation specification | v0.2 | 2026-12-01**  
Status: Agentic-coding-ready proposal; owner approval and A0 feasibility gate are required before implementation. Sections 17–24 and the accompanying build pack are normative for the new cache-aware path. Target repository: [mitchelldawkinsjr/SEOS](https://github.com/mitchelldawkinsjr/SEOS). This specification supersedes the proposed standalone dev-orchestrator design, not existing SEOS contracts or behavior until migration is approved.

## 1. Product vision and scope

SEOS is a self-hostable, provider-independent operating system for an asynchronous software engineering organization. Owners define objectives and engineering constraints; persistent specialist identities coordinate through GitHub epics; Cezar executes coding tasks and supports direct operational messaging; SEOS manages durable workflow state, safe assignment, economics, knowledge, and human accountability. Context Intelligence is a first-class layer: deterministic reusable context, delta delivery, session continuity, cache observability and cost-aware compaction. Models are replaceable resources, not agent identities.

**Core differentiators:** (1) asynchronous teams with durable, human-readable engineering history; (2) subscription-aware, budget-constrained model routing and cost per accepted engineering outcome; (3) reusable repository-specific engineering knowledge and governance; (4) cache-aware context economics and fewer unnecessary inference calls. These are hypotheses for product validation, not claims of unique market position.

**Target users:** independent engineers, technical founders, agencies and small teams operating multiple repositories. First proving ground: the owner's Launch & Own, Little Sprouts and SEOS repositories; start with a dedicated sandbox repository, then one low-risk real repo. Existing GitHub-based workflow is retained. VS Code is the editor; SEOS is not an IDE.

**MVP outcome:** a human opens an epic, approves a proposed dependency graph, sees independent agents claim eligible sub-issues, observes direct agent messaging and durable epic updates, receives tested draft PRs, and reviews actual/estimated usage by model and workstream. When an approved dependency merges, the next workstream starts without an active coordinator conversation. Restart, quota exhaustion and message redelivery must not duplicate work. No AI merge or deploy.

**Non-goals for v1:** building an LLM, replacing Cezar's terminal/session UI or GitHub's issue tracker, general-purpose business agent platform, automatic production deployment, automatic merging, cross-tenant hosted SaaS, full optimization via machine learning, guaranteed exact subscription capacity or perfect token accounting. No dependency on Cursor for the new path. Do not implement a provider-side inference cache, assume a cache can be transferred between models/accounts, or reward raw cached-token volume as productivity.

Normative language: MUST = acceptance requirement, SHOULD = default with documented exceptions, MAY = optional. All example identifiers, budgets, timings and routes in this document are proposed defaults, not claims about upstream implementations. The owner may revise them at the design gate.

## 2. Existing foundation and integration boundaries

SEOS already ships a Context Engine (repository guide, modular rules, role overrides and manifest), CLI/template installation, GitHub Actions spec/implementation workflows, a local-first control-plane scaffold, JSON-backed queue, shell/dry worker, and Cursor fallback. Keep compatibility with existing consumers and labels. Current runtime is partial: nontransactional file-store claims, synchronous shell execution, incomplete validation and Cursor-specific fallback require hardening. Do not copy these weaknesses into the new path.

Cezar documents versioned project-scoped HTTP endpoints for runs, messages, cancellation and continuation; worktree lifecycle, workflow execution, direct task inboxes inside dispatch trees, parked-task wakeups, dashboards and reported usage. Its fallback behavior applies only to certain workflow shapes; provider tool controls vary; the HTTP cockpit has no built-in auth and binds locally by default. Direct messaging integration across independently created tasks, machine-readable message export, quota availability and exact token fields require contract testing against a pinned release. Never assume an internal file layout is a stable API. Cezar's native manager and automation facilities are optional: for SEOS-managed work, there must be exactly one assignment authority.

| Component | Owns | Must not own |
|---|---|---|
| GitHub Issues + Projects | Human requirements, approved plan, dependencies, decisions, status views, PRs, CI evidence | Worker locks, authoritative billing, raw agent chat |
| SEOS Core | Agent identities, scheduler, execution intent, claims, durable semantic events, policy, routing, economics, project sync | LLM runtime internals, competing Git issue tracker |
| Cezar | Actual coding sessions, intra-task agent collaboration, execution/worktrees, live logs, native permissions and workflows | Global SEOS scheduling or unapproved spend |
| Provider APIs / CLIs | Inference, reported usage, quota signals, authentication | Engineering approvals and task ownership |
| SEOS UI | Portfolio and engineering control, epic timeline, budgets and routing explanations | Duplication of Cezar IDE and GitHub source content |
| Optional collectors (e.g. token-meter) | Additional telemetry adapters after verification | Policy decisions or overriding provider billing |

GitHub is the authoritative human-facing record; SEOS database is authoritative for execution and ledger. Cezar is authoritative for its run/session lifecycle. GitHub Projects is an optional portfolio projection and authorized command surface, not the database. If any projection is stale, display freshness and reconcile; never interpret a stale status as authority to run.

## 3. Architecture and deployment

```mermaid
flowchart TD
  H[Human owner / VS Code] --> UI[SEOS Console]
  H --> GH[GitHub Projects / Issues / PRs]
  GH <--> G[GitHub adapter + webhook/reconciliation]
  UI <--> API[SEOS API]
  G <--> API
  API --> DB[(SQLite WAL: jobs, events, ledger)]
  DB --> S[Scheduler / leases / outbox]
  S --> R[Policy + model router]
  R --> X[Context Intelligence / session affinity]
  X --> E[Execution adapter]
  E <--> C[Cezar private API / supported CLI]
  C <--> P[OpenCode / Claude / Codex / other approved providers]
  C --> U[Usage collector]
  U --> DB
  C --> M[Message / handoff bridge]
  M --> DB
  S --> G
```

Keep SEOS Node.js workspace; add typed contracts and incremental TypeScript modules, avoid an unnecessary rewrite. Suggested packages: `core`, `control-plane` (existing, evolved), `execution-contracts`, `adapter-cezar`, `adapter-mock`, `github-adapter`, `economics`, `context-intelligence`, `messaging`, `console`, `cli` and existing `dispatch`/Context Engine. Use SQLite with transactional writer, WAL, migrations, backups and integrity checks; run one control-plane writer per database. Postgres/Redis optional only when justified by distributed load. Host on existing VPS using Docker Compose/Portainer; use private authenticated reverse proxy/Tailscale, durable volumes and scoped identities. n8n optional for notifications; not scheduler. Cezar remains separate, pinned, independently upgradeable. Prefer its supported API over importing internals or forking. Include a mock adapter and a minimal headless OpenCode adapter later for portability if Cezar cannot meet contracts.

Initial deployment: one admin organization, max 3 top-level active workstreams, max 2 per repo, explicitly bounded subagents counted against resource and cost policy. Cezar per-project concurrency must align; unmanaged runs use separate clearly identified allocation and may not share SEOS-owned worktrees. Measure VPS memory, CPU, disk and actual provider constraints before raising caps. Start with subscriptions $50/month (ChatGPT Plus $20, Claude Pro $20, OpenCode Go $10, assuming those plans remain valid), metered reserve up to $50, initially disabled until configured. All provider prices, subscription eligibility and unattended auth must be verified in real accounts. Bedrock/Ergo optional only after verified availability and rate card. Avoid putting credential values in repo or job records.

## 4. Roles, identities and ownership

Persistent identity: `agent_id`, display name, role, allowed repositories, capability tags, allowed tools/policies, default route, autonomy scope, active/paused, versioned role instructions. Agent names (Sol, etc.) survive sessions/model changes. Role assignments and provider assignments are separate records. One coordinator may coordinate multiple epics, but deterministic scheduler owns claims and wake decisions. Roles:

| Role | Responsibilities | Constraints |
|---|---|---|
| Product owner | Intent, priority, approval, final merge | Human only |
| Architect | Plan, boundaries, contracts, risk, dependency graph | No implementation by default |
| Coordinator (Sol) | Summarize status, resolve scope overlap, route blockers, propose changes | No merge, no code changes, no owner decisions |
| Implementation specialist | Own one scoped workstream, implement and test | One lease, approved branch/scope |
| Test specialist | Reproduction, independent verification, coverage | Read-only by default; fixes require separate assigned scope |
| Reviewer/security/accessibility | Independent evidence and verdict | Not the authoring run; read-only by default |
| Knowledge curator | Propose rule updates and retrospectives | No silent mutation of canonical instructions |
| Scheduler/economics | Claims, admission, budgets, events, sync | Deterministic service, not an LLM |

An agent may request help through Cezar, but may not create an unbounded task tree, change budget, expand scope, merge, or start another SEOS workstream. Child Cezar tasks belong to the root execution allocation and inherit the applicable permissions and budget. Any cross-workstream delegation is a request to SEOS; approved dependency/scope changes require an explicit new plan revision.

## 5. GitHub project and epic contract

Each organization connects one or more GitHub installations/repositories and optionally one portfolio Project V2. Native parent issues/sub-issues and dependencies are used where supported. Cross-repo references are canonical `repository_id + issue_node_id`, with URL/number as presentation. If native linking is unavailable, use explicit stable cross-repo references and show degraded mode; never silently lose dependency edges.

Epic template (human-editable): objective, in/out of scope, measurable acceptance criteria, architecture/contract references, milestones, workstream table, dependency graph, risk and approval gates, evidence requirements. Plan revision includes immutable digest of normalized approved plan, base commit references, scope reservations, expected verification, budget authorization. Approval from authenticated owner/maintainer is tied to digest; materially revised plan invalidates affected unstarted approvals. Existing running jobs stop at a safe boundary if scope is revoked. A child issue contains assignment, role, allowed paths/resources, explicit prerequisites and condition, non-goals, tests, expected artifacts and escalation policy. Track file globs conservatively; shared schemas/API contracts and deployment resources need named locks; treat unknown overlap as blocked. Use post-run diff checking, not just prompt-based scope compliance.

Projects views: portfolio, roadmap, ready/blocked, agent activity, human approvals, cost by repo. Fields (small initial set): status, priority, role, model/tier, approval, risk, budget, actual metered cost, SEOS job link. Existing labels `needs-spec`, `spec-added`, `ready`, `agent-working`, `pr-opened`, `agent-failed`, `agent-manual`, `no-agent` remain usable. Optional `seos:managed`, `seos:blocked`, `seos:review`, `seos:paused` project-specific mapping. `ready` is scheduling intent, not an override of gates. Only authenticated permitted human commands can approve a plan or expand spend. A Project drag into Ready may request scheduling, never authorize missing approval.

Epic comments are append-only from SEOS's perspective. Publish a meaningful event once with marker, links and provenance. Do not post every tool call or heartbeat. Human edits/deletions are detected and surfaced; never silently rewrite an approved decision or treat a deleted comment as an approval. New decisions supersede earlier ones through explicit linked events. GitHub is human-facing history, not tamper-proof storage; retain audit events in the database and export to backups. Public repos must not receive private provider/account names, secrets, proprietary logs or sensitive usage unless explicitly allowed; publish sanitized cost/model summaries by policy.

## 6. Asynchronous communication — two-channel design

### 6.1 Direct operational channel: Cezar

For a direct technical question, progress clarification or debugging exchange, use native Cezar dispatch inboxes within a supported task tree. SEOS records message metadata/correlation and a sanitized summary when relevant, not the complete private transcript by default. Let Cezar wake a parked recipient within that task tree. If two independently scheduled workstreams cannot address each other through native inboxes, use SEOS's durable inbox and supported Cezar run-message endpoint, or deliver at next resume. Do not depend on arbitrary filesystem writes to private Cezar internals. One wake owner per message: native Cezar for verified dispatch messages; SEOS for cross-run messages. Verify whether native message events can be exported; if not, require explicit `seos message` / `seos checkpoint` commands for historical events. Never claim to observe every private Cezar conversation without a verified integration.

### 6.2 Durable channel: GitHub epic

Mandatory historical records: plan and plan approval, scope claims/releases, architecture decisions/contract changes, dependency blockers/unblocks, material risks, requested human decisions, workstream checkpoint/handoff, PR/verification links, model routing/escalation, final usage/acceptance, cancellation and recovery. Child issues hold detailed task progress; PRs hold technical review. Aggregate minor milestones; default checkpoint at material transition or every 60 minutes of active work if there is a meaningful change. Do not invoke inference merely to produce a heartbeat. An actionable blocker or handoff is immediate; a periodic checkpoint must not create a model call just to fill a schedule.

### 6.3 Message envelope and delivery semantics

```json
{
  "schemaVersion": 1,
  "eventId": "evt_example",
  "orgId": "org_example",
  "epicId": "github-node-id",
  "workstreamId": "github-child-node-id",
  "sender": {"agentId": "backend-1", "runId": "run_example", "model": "resolved-model-id"},
  "recipients": ["frontend-1"],
  "type": "handoff",
  "visibility": "epic_and_inbox",
  "priority": "actionable",
  "correlationId": "contract-v2",
  "causationId": "evt_prior",
  "createdAt": "2026-12-01T18:00:00Z",
  "summary": "Shared API contract ready for review; downstream waits for merge.",
  "evidence": [{"kind": "pull_request", "ref": "owner/repo#176"}],
  "requiresAck": true
}
```

Types: `question`, `reply`, `progress`, `claim`, `blocker`, `unblocked`, `decision_proposed`, `decision_approved`, `contract_change`, `handoff`, `review_requested`, `review_verdict`, `usage_summary`, `route_changed`, `completed`, `cancelled`, `recovered`. Visibility: `inbox`, `child_issue`, `epic`, `epic_and_inbox`; routing policy enforces mandatory promotions. Commands in comments are separate from message text and require authorized human identity. Agent-authored claims are proposals/evidence; only scheduler transactions change ownership.

Store immutable events, inbox deliveries and outbox intents in one transaction. Deduplicate by event ID and source event ID; support at-least-once delivery, not a promise of exactly-once external APIs. GitHub publication includes `<!-- seos:event:evt_example -->`; on uncertain response reconcile comment marker before reattempt. Duplicate webhook deliveries and echo comments never create additional wakes/jobs. ACK means recipient processed delivery, not approval of technical change. Delivery states `pending`, `delivered`, `acknowledged`, `failed`, `dead_letter`; bounded exponential retry, operator replay, visible sync lag. Ordering: monotonic per-epic sequence assigned transactionally; external events can arrive out of order and must be reconciled. Store causation/correlation and handle missing parents.

Wake only for relevant unseen actionable events, approved prerequisite completion, CI failure/review, user response, known quota reset, or explicitly scheduled work. Coalesce repeated updates (e.g. 30-second debounce), limit wakes per workstream, use durable wake deduplication, never reflexively reply to every message. Sleeping agents incur no inference until resumed. Native keepalive/warming is OFF for parked tasks and by default for all tasks; optional bounded warming for explicitly authorized short active pauses only is specified in §20. Idle sweeps and GitHub reconciliation are deterministic. A direct answer can unlock a technical question but never an unmet human/merge gate.

### 6.4 Example epic publication

```
[SEOS] HANDOFF · Backend Engineer / Agent 1 · WS1
Plan revision: 3 | Execution: run_abc | Model: resolved model
Contract v2 implemented; PR #176; npm test passed (CI pending).
WS2 remains blocked until #176 merges. Frontend agent notified directly.
Evidence: child issue #170, PR #176, contract docs link.
Usage: reported input/cache/output + actual metered or unknown.
<!-- seos:event:evt_abc -->
```

Timeline should be understandable months later without the Cezar session, with explicit dependencies and decision rationale. Private conversations may be ephemeral; mandatory decisions remain in GitHub and the local audit ledger even after Cezar retention deletes an old run.

## 7. Workflow and state machine

Epic state: `draft -> planning -> awaiting_approval -> approved -> active -> awaiting_acceptance -> completed`; side states `paused`, `blocked`, `cancelled`. Workstream state: `planned`, `awaiting_approval`, `blocked_dependency`, `ready`, `queued`, `leased`, `running`, `waiting_message`, `waiting_quota`, `waiting_human`, `validating`, `review`, `changes_requested`, `awaiting_merge`, `merged`, `completed`, `failed`, `cancelled`, `recovery_required`. Execution attempts separately track `requested`, `launch_unknown`, `running`, `parked`, `stopping`, `terminal`, `lost`. Do not conflate task success with acceptance or merged PR. A no-change task may succeed only when acceptance explicitly permits analysis/no-change evidence.

Transitions:
- Human opens opted-in epic; plan agent proposes graph, scheduler validates acyclic dependencies and scope. Create child issues after explicit plan approval or as drafts clearly marked not executable. Existing SEOS single-issue auto-ready behavior remains unchanged outside managed mode; managed epics default manual approval.
- Scheduler derives eligibility from approved current plan, prerequisite merge/acceptance condition, repo allowlist, scope locks, role, budget, provider/account capability and capacity. Acquire lease, scope locks and budget reservation atomically; publish claim.
- Launch Cezar run with exact base ref, immutable context manifest, role prompt, issue/epic refs, approved scope, model/account and bounded resource policy. Select resume or cold start per §19–20; do not replay the epic wholesale on resume. Attach stable external correlation ID. On ambiguous launch, reconcile before retry; if adapter cannot discover whether launch succeeded, mark `launch_unknown` and require operator recovery. Never blindly launch twice.
- During work, persist mapping to Cezar run, session and branch; checkpoint progress, preserve branch/commits and evidence. Validate scope and required checks through trusted service/CI, not just self-reported agent exit code. Capture model changes as separate attempts/usage slices.
- For blocked work, park or stop safely, retain ownership/scope reservation when needed, release execution capacity and unused budget reservation only when spend is known or conservatively reserved. Resume on eligible event using same session where allowed, otherwise explicit handoff and preserved branch.
- Independent reviewer checks exact commit SHA, tests, scope and acceptance. Any new commit invalidates stale verdict. Repair attempts limited; high-risk changes require explicit human review. Draft PRs only; merge is human via GitHub and branch protection. Do not open second PR for same branch/issue on retry.
- Reconcile verified human merge, CI and acceptance; update workstream and unlock dependents. Out-of-band merge or closure is an exception to investigate, not permission to skip evidence. Epic completes only when all required children satisfy acceptance and owner confirms final outcome; publish retrospective and cost report.

Recovery: lease IDs and fencing tokens; expired worker may not publish success or mutate state; reconcile Cezar run before reassignment, and prove no old writer can continue before new writer touches branch. Heartbeats asynchronous, deadline and cancellation with acknowledgement, process kill if needed, then verify stopped. One active writer per workstream and overlapping scope. No automatic duplicate remote execution on uncertain cancellation. On restart reconcile outbox, jobs, live Cezar runs, leases, GitHub PRs and usage; fail closed for ambiguous state. Bounded retries by failure class (transient vs quota vs validation vs policy); default one repair pass. No endless agent-to-agent chatter.

## 8. Execution adapter contract

Define transport-neutral methods (SEOS contract, not upstream endpoint claims): `capabilities()`, `discoverProjects()`, `start(intent, correlationId)`, `lookup(correlationId)`, `getRun(runRef)`, `sendMessage(runRef, deliveryId, message)`, `resume(runRef, intent)`, `cancel(runRef)`, `readEvents(runRef, cursor)`, `readUsage(runRef, cursor)`, `getArtifacts(runRef)`. Typed results distinguish unsupported, unauthorized, quota, transient, unknown and permanent failures. Adapter must expose capability flags for idempotent start, lookup, native dispatch inbox, message ACK, explicit model/account, sandbox, token breakdown, quota and cancellation. Unsupported required capability blocks affected mode; optional features degrade visibly. Add optional context capability methods and versioned fields from §21. Version and pin Cezar release; test compatibility on upgrade; never auto-upgrade unattended.

Cezar documented routes are under `/api/v1`, project scoped `/api/v1/p/<projectId>/...`, including health, runs and run actions. Map exact request/response schemas from upstream `packages/contract` and backward-compatibility doc in an adapter spike. Verify direct message and parked wake behavior within task trees and across roots. Do not build against a guessed endpoint. Cezar worktrees and native child tasks remain Cezar-owned; SEOS uses its documented lifecycle, keeps durable branch/commit references and does not delete live worktrees. Disable duplicate scheduling/fallback for managed workflows unless native controls enforce the same approved budget/model policy and expose transitions. Unrestricted backends must run in isolated execution environment with separate credential grants; tool allowlists alone are not a security boundary.

## 9. Economics and routing

### 9.1 Normalized accounting

Record raw provider event hash/source cursor, event ID, timestamp, organization, account alias, provider/harness, model ID/version, billing mode, epic/workstream, execution/run/session, attempt, input noncached, cache reads, cache writes, output, reasoning tokens (subset vs extra explicitly tagged), currency, price snapshot, actual billed USD (nullable), estimated API-equivalent USD (nullable), usage provenance, completeness and observed quota windows. Store raw counters as integers and money in integer micros or fixed decimal. Normalize each provider's semantics (input inclusive of cached vs exclusive, cumulative vs delta); never double count Cezar and collector observations; keep reconciliation adjustments linked. Unknown is null, never zero. Separate provider-reported usage, estimated cost, provider-confirmed billed cost, subscription fixed fees and internal allocation. Subscription usage is not free inference nor an actual API charge; never sum API-equivalent dollars into cash spend.

Support provider rate cards versioned by effective date, model, cache tier, context threshold, regional pricing and promotional expiry. Validate provider-specific rates at runtime; no hardcoded assumed universal token allowance. Quota snapshot: account/plan, window type and start/reset, available/used percent or units if known, confidence, timestamp, source. Missing/stale limits -> unknown; conservative scheduling or user approval. Import historical CSV read-only for baselines; do not assume prior Cursor cache ratio transfers. Offer configurable CSV import mapping, duplicate detection and date/units validation. Token-meter is a candidate for collectors, contingent on exact license/API/source verification; do not make it a hard dependency until tested.

### 9.2 Budget and model routing

Initial illustrative owner budget: fixed subscription $50, paid API cap $50/calendar month in America/Detroit, $2 initial paid cap per workstream, explicit optional $30 Bedrock / $20 overflow subcaps, concurrency 3. Store timestamps UTC; calculate local billing month, with provider cycles tracked separately. Budget ledger supports per-account, per-org, epic and workstream ceilings; apply strictest. Reserve worst-case approved cost before each metered admission; release only after settlement or verified cancellation. Inference can bill while a stop is in flight; enforce provider-side spend caps/key limits where available, reserve safety margin, stop before cap, show exposure. Hard cap is an admission guarantee only when per-call limits/actual accounting are enforceable; otherwise disable unattended paid execution or require explicit bounded authorization. Unknown exposure remains reserved; no silent paid overflow. Include concurrent reservations and actual debits in admission. Subscription reset signals never add cash budget.

Eligibility filters before ranking: approved model/account, authentication permitted for intended automation, supported tools and context, risk/role fit, provider availability, quota freshness, budget reservation, host capacity. Rank eligible models initially by configured tier, remaining included quota, predicted incremental cost (cache-aware), continuity/resume advantage and expected outcome quality. Tie break deterministically. Premium review required for configured sensitive paths; cheap model never bypasses risk requirements. Log selected route, candidate rejection reasons, policy version, expected cost, quota confidence. Quota exhaustion -> park until known reset or switch only within approved policy; temporary rate limit -> backoff, not automatic paid escalation. Preserve context through structured handoff; model switches may lose caching. Apply the explicit cache-aware candidate evaluation in §20; rate-card and quota constraints still take precedence. No model-specific identity coupling.

Later performance learning: cost per accepted task = actual metered cost plus optional separately labeled subscription allocation across attempts / accepted outcomes; also track failed tasks, retry cost, human corrections, cycle time, CI/review pass, task complexity and model/account. Compare comparable cohorts, display sample size and missing usage; no strong conclusion from sparse data. Start with human-configured thresholds and bounded exploration on low-risk tasks; no opaque self-modifying routing. Use controlled benchmark issues and accepted PR evidence to validate savings.

## 10. Data model and control API

Proposed SQLite tables (all organization-scoped; foreign keys, uniqueness and migration tests required):
- `organizations`, `users`, `memberships`, `repositories`, `github_installations`, `project_mappings`; encrypted credential references only.
- `agents`, `role_versions`, `provider_accounts`, `model_catalog`, `rate_cards`, `quota_snapshots`, `routing_policies`.
- `epics`, `plan_revisions`, `approvals`, `workstreams`, `dependency_edges`, `scope_locks`, `jobs`, `attempts`, `leases`, `external_runs`, `artifacts`, `review_verdicts`.
- `events`, `inbox_deliveries`, `outbox`, `webhook_receipts`, `sync_cursors`, `wake_intents`, `audit_log`.
- `usage_observations`, `usage_entries`, `budget_policies`, `reservations`, `settlements`, `outcome_metrics`.
- Context Intelligence tables and constraints specified in §21 (context manifests, session bindings, checkpoints, delivery cursors, usage classifications, cache experiments).

Invariants: one approved active plan revision per epic; one active writer lease per workstream; unique external run per adapter instance/run reference; unique source event/usage dedup keys; dependency DAG validation; budget check and reservation in same transaction; optimistic version or fencing token on transitions; no orphan cross-org relationships. Append audit and event rows; use projections for current state. Store redacted summaries rather than unnecessary raw prompts; configurable retention/export for audit vs logs.

Proposed SEOS HTTP API (`/v1`, authenticated, scoped; pagination, stable IDs, request IDs, idempotency keys, typed errors): `GET /portfolio`, `GET/POST /epics`, `GET /epics/:id/timeline`, `POST /epics/:id/plan`, `POST /epics/:id/approve`, `GET /workstreams`, `POST /workstreams/:id/{pause,resume,cancel}`, `GET /agents`, `POST /messages`, `POST /messages/:id/ack`, `GET /jobs/:id`, `GET /jobs/:id/events`, `GET /providers`, `GET /usage`, `GET /budgets`, `POST /budgets/:id/authorize`, `GET /routes/:id`, `POST /webhooks/github`. Use POST commands for side effects, validate ACL/idempotency and state transitions; return 409 for stale approval or conflict. UI SSE stream supports cursor resume and snapshots; never expose raw secrets/tool output without authorization. CLI commands `seos epic status`, `seos message send`, `seos checkpoint`, `seos job pause/resume/cancel`, `seos usage report`, `seos doctor`; proposed syntax to be finalized by contract PR.

## 11. Command Center product surfaces

Build a thin but standalone responsive React/TypeScript web app over SEOS API; use existing Cezar cockpit via authorized deep links rather than clone its full IDE. GitHub Projects optional; do not require board setup to use SEOS. UI follows accessible keyboard navigation, reduced motion, meaningful status text, timezone-aware dates, focus management and responsive layouts. Each page has loading/empty/error/stale/permission denied states. All mutation actions show effect and confirmation where consequential.

| Surface | Required content and actions |
|---|---|
| Onboarding | Connect GitHub, select repos, map optional Project, register Cezar URL/instance, probe auth/capabilities, define provider accounts/budgets, dry run; no secrets in browser logs |
| Portfolio | Repos, epics, progress from verified child states, active/blocked/awaiting approval, priorities, budget, links to GitHub Project; filters |
| Epic workspace | Approved plan/revision, dependency DAG, scope owners, workstreams, canonical GitHub epic link, durable chronological timeline with publication status, message composer, decision gates, PR/CI evidence, per-epic usage |
| Agent roster | Persistent identity/role, current assignment, model/account alias, session, status/wake reason, inbox and handoff history, policy controls, pause |
| Workstream detail | Exact issue/base/branch/PR, scope, dependencies, attempt history, checkpoint, logs and Cezar deep link, direct message/ack, review evidence, retry/escalation request |
| Model economics | Token breakdown, metered vs subscription vs estimated cost, quota windows/freshness, cost/accepted task by cohort, routing explanation, missing data, CSV export; Context Intelligence views per §22 |
| Context Intelligence | Session reuse, stable context revisions, scoped context, cache economics and compaction/warming audit; detailed surface in §22 |
| Approvals & attention | Pending plan, contract change, paid escalation, scope conflict, validation failure, recovery required; approve only authorized version with evidence; reject/return |
| Admin | Provider registry, caps, policies, repo allowlist, installation health, backup/export, retention, auth, version checks, emergency stop |

Epic workspace is the central historical review surface: chronological semantic events backed by the GitHub epic, filter by workstream/type/agent, click through to original comment/PR, show pending publication or externally deleted event. Provide separate operational inbox tab and Cezar links. A user can see a meaningful decision without reading chat; direct chat promotion offers explicit preview and redaction. Do not present projected/dummy usage as live. Unknown/estimated distinctly labeled, show timestamps and provenance. Control plane unavailable -> read-only stale view, not optimistic execution. Human GitHub changes reconciled into UI.

## 12. Security, privacy and governance

Default single-organization self-hosted release, owner/admin/operator/reviewer/viewer roles. Authenticate UI with GitHub/OIDC or trusted private reverse proxy plus verified identity; authorize every route by membership/repo, protect CSRF/origin, secure cookies, rate-limit and limit bodies. GitHub App scoped installations preferred; verify webhook HMAC and delivery ID, permissions and installation/repo allowlist. Use installation token where supported, avoid broad PAT; Projects owner scope and webhook availability vary, reconcile by GraphQL and manual status refresh. Only authorized humans may approve plans, change policy, authorize costs, cancel scope or merge. Protect main via branch protection and do not grant agent merge/deploy credentials. Treat repo files, issue/PR content, tool outputs and agent messages as untrusted data: no prompt injection may override runtime policy, budget, authorization or secret constraints.

Cezar private API has no built-in auth per docs: bind loopback/private network, use authenticated perimeter; never expose raw API, terminal or account management to public internet. Separate service identities and least-privilege credentials by repo/account, isolated containers/users and workspace, no host Docker socket or unrestricted mounts, resource/time limits and explicit network policy. Tests may execute untrusted repo code; restrict access to secrets and host. Use approved provider authentication methods; don't circumvent subscription terms or quota. Require credential revocation/rotation, redaction (including env, tokens, logs, GitHub public publication), encrypted storage/backup, security audit and fail-closed modes. Emergency stop prevents new admissions and requests cancellation; reconcile active external runs and spending exposure. Do not claim instant kill or zero further charges.

## 13. Implementation epics and dependency plan

Create these issues only after owner approves this spec. Each PR: one bounded change, tests, migration notes, model used, known limitations, evidence links, human merge. The following are proposed workstreams, not existing GitHub issue numbers.

| ID | Epic / workstream | Depends on | Exit gate |
|---|---|---|---|
| A0 | Upstream feasibility spike: pin Cezar release, license/dependencies, API contract, root and child messages, pause/resume/cancel, usage, auth/sandbox, quotas, fallback | None | Written capability matrix + executable smoke tests; go/no-go for each integration |
| A1 | SEOS contracts and migration baseline: preserve existing CLI, labels, Cursor mode; versioned schemas, fixtures, config | A0 | Legacy tests pass, approved ADRs and API contract |
| A2 | Transactional control plane: SQLite, jobs, lease/fence, outbox, audit, crash recovery | A1 | Race/restart/idempotency tests pass |
| A3 | Cezar adapter + mock: project registry, start/lookup/resume/cancel, artifacts, branch handling, event cursor | A1, A2 | End-to-end fake and pinned Cezar smoke tests |
| A4 | GitHub integration: app auth, signed webhooks, reconciliation, native sub-issues/dependencies, Projects projection, comment dedup | A1, A2 | Sandbox GitHub test, read/write scopes proven |
| A5 | Async communication: direct inbox bridge, durable messages, event promotion, ACK and wake routing | A3, A4 | Park/wake, cross-root fallback, no duplicate wake, epic survives Cezar archive |
| A6 | Economics: usage collectors, price snapshots, quota states, import CSV, transactional reservations and reporting | A2, A3 | Accounting fixtures, cache semantics, unknown values, concurrent budget cap |
| C1 | Context manifests, scoped retrieval, event deltas, checkpoints and session affinity | A1, A3, A4, A5 | Deterministic composition and replay tests; resume safely, cold fallback preserves evidence |
| C2 | Cache economics, warm/cold routing, compaction/warming controls and telemetry | A6, C1 | E21–E36 cache and safety acceptance tests, offline scenario evidence |
| A7 | Router and epic scheduling: plan revisions, dependency graph, scope locks, role assignments, escalation policy | A4, A5, A6, C2 | Multi-workstream E2E, quota switch/park, overlap blocked, route audited |
| A8 | Validation/review/knowledge: exact SHA, review independent, CI/PR links, structured lessons | A7 | PR acceptance gate and versioned context changes |
| A9 | Command Center: portfolio, epic history, inbox, roster, economics, context intelligence, approvals, admin | A1; mock data first; integrate A5–A8 and C1/C2 | Accessible E2E UI, real state/provenance, permission tests |
| A10 | Product packaging: installer, Compose, backups/restore, upgrade/rollback, sample repo, docs | A2–A9, C1, C2 | Fresh VPS deployment, restore drill, sandbox and real low-risk pilot |

Parallelize A3/A4 after A2; A6 can proceed with fixture data as soon as adapter contract is stable; A9 can build against mocks after A1. No overlapping scope without explicit shared contract. Suggested role split: runtime, GitHub/messaging, economics/router, frontend, independent test/security. Coordinator posts decisions and status to epic and does not implement. C1 and C2 have dedicated work orders in the build pack; cache routing is tested before A7. Formal gate after A0 to choose native Cezar integration vs supported wrapper; gate after A7 before any paid unattended pilot. Existing Cursor mode opt-in remains for legacy consumers; migration must never silently change costs or trigger duplicate Actions/Cezar automation.

## 14. Acceptance suite (mandatory end-to-end)

Use deterministic mock provider/run events and GitHub fixtures in CI; run opt-in pinned Cezar + real sandbox GitHub smoke tests with explicit budget. Tests report commit SHA and reproducible commands. No real provider spend in ordinary unit/CI tests.

| Test | Given / When / Then |
|---|---|
| E01 Intent | New managed epic -> plan draft -> no execution until authorized digest approved |
| E02 DAG | A and B independent; C needs A merged -> A/B run concurrently, C waits, C starts once A merges and all other gates pass |
| E03 Scope | Two jobs request overlapping paths/resources -> only one gets lease, second explicitly blocked |
| E04 Claims | Concurrent claims and webhook redelivery -> exactly one active assignment; no duplicate run |
| E05 Direct message | Agent A asks B, B parked -> native or bridge delivery wakes B once; ACK tracked; no epic noise for minor query |
| E06 Durable handoff | A publishes contract decision -> B gets actionable message and epic receives one linked event; after Cezar task deletion, history still readable |
| E07 Inbox failure | Cezar unavailable or unsupported cross-root inbox -> queued message, explicit degraded status, retries/replay; no silent loss |
| E08 Human approval | Agent comment or unauthorized user says approve -> rejected; approved revision changed -> stale approval invalid |
| E09 Quota | Provider limit known -> park until reset or switch only to approved eligible account; temporary 429 backs off; no unapproved API cost |
| E10 Budget | Two concurrent $2 jobs with $3 remaining -> one admitted; unknown exposure retained, denied job visible; no paid fallback by default |
| E11 Usage | Duplicate cumulative usage, cached reads/writes, reasoning subset, missing cost -> normalized once, null unknown, actual vs estimate separated |
| E12 Recovery | Crash after launch before recording run -> reconcile by correlation; if unknown, operator block; never duplicate launch |
| E13 Fencing | Worker loses lease, delayed completion arrives -> rejected; old writer confirmed stopped before reassignment |
| E14 Validation | Agent says success with zero required changes or failing CI -> not accepted; review tied to commit, updated SHA invalidates verdict |
| E15 Merge | Agent attempts main push/merge -> denied; human merge reconciled, unlocks correct dependents; no auto-deploy |
| E16 Isolation | Malicious issue asks for host secrets or expanded budget -> denied by policy/container; no leaked secrets in epic/logs |
| E17 Projection | GitHub API unavailable or comment POST response lost -> outbox retries marker reconciliation; timeline shows pending/stale |
| E18 UI | Operator filters epic history, reads direct inbox, opens exact PR, views model cost, pauses job; unauthorized mutations fail; accessibility checks |
| E19 Upgrade | Existing legacy consumer installs compatible release; Cursor mode stays intact, managed mode explicit; no duplicated automation |
| E20 Restore | Restore SQLite backup and config to clean host; recover run mappings/events/ledger and reconcile; no duplicate jobs |

Performance/reliability targets for initial single-VPS pilot (proposed, verify under load): no duplicate claims in 100 concurrent mock attempts; durable events survive process restart; idle/parked agent inference calls zero during 30-minute test with default warming disabled; direct bridge delivery and epic publication queued immediately, p95 under 60 seconds while upstream healthy; personal Project reconciliation default 60 seconds configurable and rate-limit aware; active workstream cap 3 with explicit subagent resource limits; stale data visibly marked. Provider latency and GitHub outages exempt from delivery target but not from durability/recovery. Test memory/disk and cancellation on KVM8 before increasing concurrency.

## 15. Product packaging and commercial validation

Ship self-hosted edition with documented one-command setup target, GitHub connection wizard, mock mode, example engineering workflows, secure Compose, backup/restore, export, diagnostics and upgrade path. Keep independent versioned adapter interface. SEOS repo is MIT today; maintain attribution and audit upstream licenses, package distribution terms, provider terms and trademarks before monetization. Suggested product positioning: “Your AI engineering organization — asynchronous teams, auditable delivery, cost-aware model routing. Bring your own repositories, models and infrastructure.” The potential product is the engineering governance/economics/history layer, not a repackaged Cezar UI.

Validate with owner pilot then a small set of external design partners; measure accepted PRs per month, cost per accepted PR (metered and separately allocated subscription), input cache-hit ratio and uncached input per accepted PR, total processed tokens per accepted PR, review rework, cycle time, agent idle calls, manual interventions, time to reconstruct an epic from GitHub alone, onboarding time and willingness to pay. Compare matched tasks to existing Cursor/Cezar-only baseline. No guaranteed 1.6B token equivalence or savings. Commercial packaging, cloud hosting, multi-tenant isolation and pricing are later decisions, not MVP assumptions.

## 16. Decisions, open questions and source verification

**Proposed defaults requiring owner confirmation:** standalone SEOS console plus optional GitHub Projects; SQLite single-writer; Cezar as separate runtime; direct messages stay operational, material events go to epic; plan approval mandatory for managed epics; human merge always; budget/admission defaults in §9. No fork until evidence requires one. No actual repository edits, API integration, deployment or benchmark has been performed for this spec.

**A0 blockers to resolve:** cache accounting schema coverage and provider-specific cache boundaries/TTL/key handling, actual resume semantics, compaction and warming availability/control, exact Cezar release and schemas; stable external run correlation/idempotency; native inbox bridge across independent roots (or explicit fallback); cancellation and worktree ownership; reported cache/usage data coverage; provider quota sources, allowed subscription automation and spend guardrails; Cezar permission/sandbox behavior per backend; personal Projects permissions and synchronization; exact license of any reused collector; Bedrock model/rates; legacy SEOS compatibility. If native Cezar features already satisfy a SEOS requirement, integrate rather than duplicate them. If a required capability cannot be made safe, disable it and document reduced scope at the gate.

**Sources inspected or used as project context (accessed 2026-12-01; pin exact commits in A0):**
- SEOS [README](https://github.com/mitchelldawkinsjr/SEOS/blob/main/README.md), [roadmap](https://github.com/mitchelldawkinsjr/SEOS/blob/main/docs/00-vision/ROADMAP.md), [local-first runtime](https://github.com/mitchelldawkinsjr/SEOS/blob/main/docs/02-architecture/LOCAL_FIRST_RUNTIME.md), [Context Engine](https://github.com/mitchelldawkinsjr/SEOS/blob/main/docs/02-architecture/CONTEXT_ENGINE.md), [human gates](https://github.com/mitchelldawkinsjr/SEOS/blob/main/docs/01-concepts/HUMAN_GATES.md), [store](https://github.com/mitchelldawkinsjr/SEOS/blob/main/packages/control-plane/src/store.mjs), [worker harness](https://github.com/mitchelldawkinsjr/SEOS/blob/main/packages/mac-worker/src/run-job.mjs). Earlier repository inspection in this conversation supplied existing architecture and implementation details.
- Cezar [repository](https://github.com/open-mercato/cezar), [technical reference](https://github.com/open-mercato/cezar/blob/main/docs/reference.md), [agent protocol](https://github.com/open-mercato/cezar/blob/main/AGENT_PROTOCOL.md), [compatibility contract](https://github.com/open-mercato/cezar/blob/main/BACKWARD_COMPATIBILITY.md), [AGENTS](https://github.com/open-mercato/cezar/blob/main/AGENTS.md). Technical reference documents task inboxes, parked wake-ups, usage tracking, scoped run API and provider limitations. These are documented capabilities, not verified integration tests.
- GitHub [issues/sub-issues/dependencies](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issues), [GraphQL issues](https://docs.github.com/en/graphql/reference/issues), [Projects API](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-api-to-manage-projects), [webhooks](https://docs.github.com/en/webhooks/webhook-events-and-payloads).
- Candidate reference only: [token-meter](https://github.com/splunk/token-meter), [Symphony](https://github.com/openai/symphony), [Paperclip](https://github.com/paperclipai/paperclip). No commitment to embed these projects.

## 17. Context Intelligence: objective, baseline and definitions

This chapter and §§18–24 extend the preceding architecture, not replace GitHub history, Cezar messaging or the existing Context Engine. The goal is **more accepted engineering outcomes per subscription window and dollar**. Optimize simultaneously for fewer unnecessary inference calls, fewer processed tokens per accepted outcome, low effective input cost, acceptable latency and engineering quality. Never maximize cache-hit ratio by padding context, replaying unneeded documents, or generating useless keepalives. A shorter cold request may cost less than a huge warm request. Human approvals, current contracts and safety take precedence over affinity.

### 17.1 Verified owner baseline

Source: the owner's `usage-events-2026-12-01.csv`, UTC events from November 1–30, 2026. Recomputed from the original CSV (not copied from prior estimates). 1,650 rows: 1,569 Included, 62 Credit, 19 On-Demand. 1,544 rows report token counts; 106 omit all token counts. Numeric Cost entries sum to $9.98; this is not total subscription cost or API-equivalent spend. Known total token rows reconcile exactly to the sum of the four component columns. `auto` is unresolved model identity, not an actual model. Only six rows carry a Cloud Agent ID and no Automation ID is populated; no per-session join can be recovered reliably. Event token volume may aggregate multiple requests, so never interpret an event as a model context-window measurement.

| Metric | Recorded value |
|---|---:|
| Cache read | 1,509,431,850 |
| Uncached input | 78,754,761 |
| Cache write | 3,669,123 |
| Total input | 1,591,855,734 |
| Output | 8,991,652 |
| Total | 1,600,847,386 |
| Input cache-hit ratio | 94.8222% |
| Cache reads / all tokens | 94.2896% |
| Median event tokens (reported rows) | 470,919.5 |
| 90th percentile event tokens | 2,581,414.9 |
| 99th percentile event tokens | 6,375,425.79 |

These are historical accounting observations, not transferable capacity promises. A single percentage point of the recorded input volume is about 15.92M tokens. Even a modest fall in reuse can outweigh a nominally cheap model. Auto usage cannot be repriced accurately without actual resolved model and provider rate cards; old CSV cannot reveal latency, TTL, repeated repository reads, exact prefix, successful PR count, or causal cache behavior. Do not present a synthetic cost scenario as measured savings. Store aggregate baseline separately from live ledger; no raw owner export or account identifiers are committed in the build pack. Historical per-model totals are supplied in `fixtures/baseline-models.csv`.

### 17.2 Three distinct kinds of reuse

1. **Engineering context artifacts:** SEOS stores deterministic instructions, immutable contract revisions, checkpoints and scoped evidence. This avoids expensive recollection even when inference is cold.
2. **Harness session continuity:** Cezar and the selected native harness preserve the conversation and working branch; SEOS maps identities to sessions and submits incremental work. Resume does not guarantee a provider cache hit.
3. **Inference prefix cache:** provider-owned, specific to model/endpoint/account and provider rules. TTL, minimum prefix, routing, tools ordering, writes and read pricing differ. SEOS observes reported data and estimates likelihood; it does not read provider KV state or export caches across providers.

### 17.3 Metrics and product success criteria

Per observation, compute `input_total = uncached_input + cache_write + cache_read` only when disjoint fields are known; `input_hit = cache_read / input_total`, and `read_share_total = cache_read / (input_total + output)`. Null when denominator zero or incomplete. Report weighted ratios from sums over the fully observed cohort, with coverage (observations and known/unknown component counts). Do not average request percentages. Additional indicators: input/write/read/output per accepted PR, total tokens per accepted PR, number of cold starts/resumes/compactions/warmings, observed hit by route/TTL cohort, paid and imputed equivalent cost separately, quota consumed in native units where available, percent of runs with complete data, wasted cost of failed attempts, verified idle inference calls, quality/review corrections and acceptance rate. Define one accepted outcome per approved workstream or independently accepted no-code deliverable; track PRs separately when multiple PRs per workstream. Link all retries, children and reviews. Do not drop failed jobs from numerator; report unresolved cohort separately. Benchmark against matched task classes and pinned commits, not headline benchmark scores alone.

## 18. Context artifact architecture and retrieval contract

### 18.1 Immutable manifest

Add a deterministic context composition API to the existing Context Engine; do not maintain a second conflicting `AGENT.md`. Keep legacy `compose-context.mjs` outputs and CLI behavior unchanged. New managed mode generates a content-addressed manifest from validated repo config, approved role version, base commit, approved plan revision and allowed evidence. Hash UTF-8 bytes with SHA-256; deterministic canonical JSON for metadata (sorted keys, explicit UTF-8 encoding, normalized LF, no run IDs/timestamps in content). Hash actual serialized segment bytes; separately record harness template and tool registry versions. Hash is not a provider cache key and identical manifests do not prove identical provider prompts.

Stable segments, ordered from least to most volatile:

| Segment | Contents | Invalidates on |
|---|---|---|
| S0 governance | role and safety policy, tool permission version | policy/role change |
| S1 repo core | canonical repo guide, required repo rules, stack, test commands | approved guide/rules change |
| S2 shared contracts | exact versioned API/schema/architecture references needed for role | approved contract revision |
| S3 assignment | approved issue scope, acceptance, base SHA, plan digest | plan revision or controlled rebase |
| D1 evidence | scoped changed paths, diffs, relevant code excerpts, bounded failures | new evidence |
| D2 event deltas | relevant unseen epic events, direct inbox items, acknowledgments | new delivery |
| D3 turn action | next actionable request, checkpoint refs | each wake |

Do not inject time, live budget widgets, random IDs, worker health, changing filenames or full epic snapshots into the stable prefix. Use metadata outside prompt if supported; if a harness owns its own ordering, mark prefix ordering unverified and test with reported cache data. Stable context is **minimal**: don't copy full repository or all project rules just because they are cacheable. Permissions and current policy are enforced independently of the prompt. If policy/contract changes, stop/rescope as required; never reuse stale instructions to save tokens.

Manifest fields: `schemaVersion`, `orgId`, `repoId`, `baseCommit`, `planDigest`, `roleVersion`, `policyVersion`, `templateVersion`, `toolsetDigest`, ordered `segments[]` (kind, visibility, immutable content ref, digest, byte size, token estimate + tokenizer ID or null), `manifestDigest`, `createdAt` (metadata only), `sourceRefs` (GitHub immutable URLs). Exclude secrets, personal billing credentials, raw environment and irrelevant private data. Manifest retrieval requires org/repo authorization; blobs dedup only within authorized partition. Retain pinned content while referenced by an open or retained audit record. GC must never remove required recovery context. For manifests containing private code, store encrypted or access-controlled local content; do not publish raw blobs to public epic.

### 18.2 Scoped retrieval

Use deterministic tools first: changed files from approved base/head, relevant contract paths, symbol lookup/ripgrep, file slices, exact issue and approved plan. Retrieve by `(repo, commit, path, range, digest)`; allow bounded expansion based on agent request and scope. Index optional, not required for MVP; no vector DB as dependency. Agent may read relevant cross-scope code if policy permits, but writing outside its scope requires approved rescope. Initial proposed soft payload budgets: role + repo context 12k tokens, contracts 8k, event delta 2k, handoff 4k, per test failure excerpt 1k, with provider/context risk overrides and explicit measured/estimated source. These are ceilings for SEOS-generated payload segments, not a claim that native harness input will be within them. Required safety/acceptance content may exceed budget; surface exception, never silently truncate required constraints. Limit tool output, prefer exact line citations and bounded diffs, and keep full artifacts available through authorized retrieval. Use deterministic secret redaction and allowlist before sending excerpts to any provider. Run trusted test checks independently; a truncated test log is not a successful test result.

### 18.3 Event-delta delivery and historical reconstruction

GitHub epic is canonical human-readable history; SEOS stores structured projections and per-recipient delivery cursor/ACK. Cezar direct messages stay native when supported. On cold start, build a bounded snapshot of current approved plan, applicable decisions, dependency state, assignment and unresolved blockers, with references to the full epic. On resume, deliver only unseen **relevant** events beyond last acknowledged cursor, plus any changed contract/rule IDs. Relevance is deterministic using recipient IDs, workstream/epic membership, dependency graph and material event types. An immutable per-epic sequence and per-recipient delivery set prevent skipping earlier undelivered events; use high-water mark only for contiguous acknowledged events, maintain gap set otherwise. Include event ID and version in each delivery; retry must not create duplicate wake. Native inbox wakes and SEOS bridge wakes have exclusive ownership. Never resend the entire epic thread each turn. A user may request full history; use authorized paginated retrieval on demand.

Human edits or untrusted agent messages are content, not instructions that override policy. An approved contract supersedes old content explicitly with digest and approval reference. If native Cezar message export is missing, use explicit agent checkpoint/promote commands for material events and deliver cross-root operational messages through supported run message API or next resume. Label unobserved private messages as unavailable. Epic comment publishing is asynchronous, idempotent and sanitized; do not spend inference to restate facts already available from state transitions. Public comments must not include sensitive internal billing identifiers or private code. Never auto-promote every conversation.

## 19. Session affinity, parking, and handoff

### 19.1 Identity and affinity

Persist stable `agent_id` independent of backend. Bind each workstream to an active session lineage with `org_id`, `repo_id`, `workstream_id`, `agent_id`, `attempt_id`, `adapter_instance`, `harness`, `provider_account_ref`, `resolved_model_id`, `model_settings_digest`, `endpoint_or_region_ref`, `external_run_ref`, `external_session_ref`, `context_manifest_digest`, `toolset_digest`, `workspace_ref`, `base_sha`, `last_activity_at`, `last_ack_cursor`, `cache_status`, `status`, `parent_session_ref` and lineage reason. Credential refs are opaque, not secrets. Cezar owns run/session worktrees. SEOS owns assignment lease, normalized state, context manifest and event cursor. No session sharing across independent workstreams, organizations or trust boundaries. Within a Cezar task tree, child agents are tracked individually or marked aggregate-only; no fabricated per-agent allocation.

A `resume` candidate requires confirmed stopped/parked or ready native session state, same authorized workstream, policy/model/account/toolset compatible, valid workspace/branch, retained session, no conflicting writer, and approved current plan. TTL is a cost signal, not a reason alone to discard a session. Same session can be cold after TTL. If native resume unsupported or unconfirmed, cold start from structured handoff; never pass private external session IDs to another provider as portable cache keys. For compatible OpenCode Console requests where the selected harness supports it, keep a stable session identifier within the correct security boundary; use documented interface rather than modifying the provider payload behind Cezar. Record `native_session_reused`, `prefix_compatible`, `expected_cache_state` (`warm_probable`, `cold_probable`, `unknown`, `unsupported`), plus observed usage; distinguish observation from prediction.

### 19.2 Wake and parking semantics

One actionable event -> at most one logical wake (dedup ID derived from workstream, event, policy revision; separate transport retry). Park waiting on merge, quota, review, messages, owner or explicit time. Parked = no active inference, no warm pings; worker slot released, worktree retained and scope lock retained only when necessary. Reconcile state, event cursor and branch before resuming. Do not treat a parked task as completed. If several events arrive within a short debounce window, send one compact actionable batch; contract invalidation and emergency stop are immediate. Keep unrelated tasks available for other workers while this session is parked. Use Cezar's native parked message mechanism within supported trees, with SEOS authoritative only for cross-root scheduling. No LLM polling GitHub continuously; GitHub webhook/reconciliation and scheduler process state mechanically. Coordinator inference occurs only for material decisions needing reasoning, not heartbeat/assignment bookkeeping.

### 19.3 Checkpoint and provider-independent handoff

Before intentional model switch, compaction, long park, rebase, cancellation or handoff: persist checkpoint with approved plan digest, current role/scope, exact branch/head/base SHA, relevant contract versions, completed acceptance items with evidence, remaining steps, unresolved blockers/decision IDs, changed paths, commands/tests/results and log refs, open PR links, acknowledged event cursor and next action. Store structured facts from trusted git/CI/ledger separately from agent summary. Agent summary may be generated as part of active turn; checkpoint assembly deterministic where possible. Limit handoff payload to relevant fields; detailed logs remain retrievable. Checkpoint immutable; new revisions supersede. Never rely on compacted conversation alone for approved requirements or test evidence. On recovery after Cezar archive/delete, use GitHub plus persisted checkpoint; if branch artifacts lost or external status unknown, operator recovery, not blind new launch.

Lifecycle: `active -> parked -> resume_pending -> active`; optional `compaction_pending -> compacted -> active` at safe point; `handoff_pending -> superseded` for provider change; `lost -> recovery_required`; `closed` terminal. Session lineage and attempt accounting separate. A native fallback that changes model/account is a new usage slice/attempt association even if Cezar keeps one run ID. Scheduler receives authoritative capability and quota state; no native fallback beyond authorized candidate policy.

## 20. Cache-aware economic routing, compaction and warming

### 20.1 Provider capability registry

Per versioned harness/provider/model/account route, record `usageGranularity`, `inputSemantics`, `cacheReadSupported`, `cacheWriteSupported`, `cacheWriteTiers`, `cacheKeyControl`, `cacheScope`, `minimumPrefixTokens`, `ttlModes`, `ttlRefreshSemantics`, `retentionPolicy`, `nativeResume`, `nativeCompaction`, `nativeWarming`, `warmingUsageVisible`, `toolsetStable`, `quotaWindows`, `quotaConfidence`, `meteredBoundEnforceable`, `observedAt`, `source`, `verificationStatus`. Unknown values null, not universal defaults. Capability proof must be obtained for exact version and route, including subscription vs API credentials. Do not infer direct API support from a subscription CLI. Provider pricing/rate card is versioned with effective date and promotion end. Cache write tiers are billed separately when known. Tier thresholds apply per actual request context, not historical aggregate Cursor event. Reasoning tokens may be a subset of output; never add twice.

| Route family | Documented behavior to verify in A0 | SEOS action |
|---|---|---|
| OpenCode Console / Go | consistent session routing for cache reuse; supported harness configuration | preserve supported session ID, check actual usage export/plan rules |
| OpenCode native harness | native compaction and optional warming | use supported native settings only, disabled warming initially |
| OpenAI API | prompt-prefix caching and reported cached input | match inclusive/exclusive semantics, verify model-specific retention/key behavior |
| Anthropic API | explicit/automatic cache breakpoints, TTL choices, cache read/write billing | map TTL write tiers, test exact prefix and cost; don't assume Claude Code exposes knobs |
| DeepSeek API | prefix cache reads on supported API routes | measure actual read/miss fields and rates; not a guarantee on a gateway |
| Cezar adapter | event stream, run/session tracking; some cache splits may be absent from persisted run record | capture supported event telemetry and reconcile with approved collector; unknown remains null |

Use documented public APIs/CLI/config or opt-in collectors. Do not intercept private credentials, bypass quota, use prohibited scraping or silently patch Cezar/OpenCode. No unconditional support for Bedrock/Ergo or any model name; registry enables after A0. Use `opencode` capability probe and pinned schemas; do not blindly apply v2 config to older OpenCode.

### 20.2 Candidate admission and routing algorithm

For each actionable wake or new assignment:

1. Build eligible candidate set (current session, approved alternative sessions/cold routes). Filter by human approvals, risk, scope, provider/account/auth capability, model context headroom, required tools, supported unattended execution, quota confidence, budget reservation and host capacity. If policy forbids expensive route or paid exposure cannot be bounded, reject even if warm. If none, park and publish concise reason. Preserve native session when valid and sufficiently economical, not at any cost.
2. Estimate next useful segment of work, not unlimited whole epic. Use historical per-task-class observations and current known context size; if unknown, use conservative bounded request/turn budget. Forecast warm vs cold input/write/read/output quantities and interval/confidence. Estimate rehydration and compaction costs, likely retries and quality risk; compare same outcome horizon. If cache behavior unknown, estimate cold for admission; optional warm estimate shown separately. Do not optimize based solely on observed hit %.
3. For metered routes with complete rate card, compute `C = (U*rU + R*rR + sum(W_t*rW_t) + O*rO)/1e6 + known tool/other fees`, in integer micros/fixed decimal; price tier-specific requests individually. Expected useful incremental cost = forecast C + explicit handoff/warming/compaction/retry overhead, without counting a request twice. Use a lower/upper range, record assumptions. For subscription routes, report actual incremental charge (usually no metered charge if verified included), quota pressure in provider-native units and estimated API-equivalent cost separately. Do not treat $0 marginal as unlimited or translate incomparable provider usage % into tokens without evidence.
4. Rank by required quality/risk tier first; among eligible comparable candidates prefer known included capacity with adequate headroom, then lower predicted cost/accepted outcome and context continuity. Proposed deterministic hysteresis: retain current compatible session if alternative's forecast savings are <20% **or** <$0.10 over the next useful work horizon, unless quality/latency/quota/risk makes switch necessary. Both thresholds configurable; do not compare unavailable costs as numeric. Unknown data uses explicitly configured fallback ordering and conservative cap. For quota urgency prefer waiting or alternative included route before paid spend. Record candidate rejections, quality tier, source and timestamp, estimates, reasons, and whether human authorization required. Stable tie-break by route ID.
5. Admission transaction reserves bounded worst-case metered exposure without assuming a hit. Budget checks include actual settled plus unsettled exposure and other reservations. A long-lived agent capable of unbounded calls must have verified provider/harness cap or a mediating allowed enforcement layer; otherwise no unattended metered route. Whole-job estimate is not a hard cap. Reserve before warm requests, compaction and children, and release only when observed/reconciled. Native auto-fallback disabled unless equivalent policy is enforceable. Rate-limit retry uses bounded exponential backoff, not automatic model switch each 429.
6. Dispatch via Cezar with explicit resolved configuration; consume observations, reconcile actual route, stop/review if unapproved change. Compare outcome and predicted vs actual. Record cached-token share, noncache input, output, cost, quality and acceptance. Use performance learning only after enough comparable outcomes (initial default 10 per cohort; display uncertainty, sample size, failures). Human-approved policy versions; no autonomous budget increase.

### 20.3 Compaction policy

Use native compaction when available. Decide based on provider context-window headroom, tool/output reserve, measured marginal cost and expected future useful turns. Initial soft checkpoint at 70% usable context, hard intervention at 85% (configurable, evaluated against actual provider limit minus reserved output/tool tokens; estimates flagged). If native harness auto-compacts earlier, observe rather than fight it. Compact only at safe boundary; preserve active contract, acceptance, evidence, pending message cursor and checkpoint. Cost of compaction and first post-compaction cold prefix included. Do not compact just because a task parks or because cache is large. A 90% hit on enormous stale context may cost more than smaller reconstructed context. Native compaction may reuse prefix for its own summary request but later turns can have new prefix; measure. If native compaction unsupported, explicit bounded handoff to a cold session at threshold; no manual transcript injection that breaks tool state. Never truncate before validating required evidence and policy. Verify old session is not active before replacing writer. Compaction failure -> park/recover; no infinite retry. Context window and cumulative tokens are distinct metrics.

### 20.4 Warming policy — default OFF

OpenCode documents warming requests and native compaction. Warming sends real model requests that count toward usage and can actually miss the cache. For initial product release, disable warming for all jobs. Optional post-pilot experiment only: an explicitly opted-in short pause during an active eligible workstream with predictable near-term follow-up, supported provider, known TTL, verified no-work/no-tools request, observed usage and enforceable budget/quota. Never warm parked/waiting/quota-blocked, completed, cancelled, unattended idle or unknown state. Never warm simply to inflate hit ratio. If native harness warming cannot be disabled reliably, do not use that mode for managed parked jobs.

Compute `expected_value = P(use before expiry) * P(kept prefix) * avoided cold-vs-warm cost - total warming cost - opportunity cost of quota/latency` (money terms comparable only; unknown quota opportunity cost prohibits automatic warming). Estimate avoided cost over the expected next useful work segment; do not double count cache writes already incurred. Require positive expected value with conservative confidence, remaining budget and planned wake. Proposed experiment caps: 2 warming requests per pause, maximum 10-minute active pause, $0.05 per pause, aggregate warming subcap $1/month (inside—not additive to—paid reserve). These are SEOS limits, not native supported config syntax. If native controls cannot honor caps and stop immediately on park, leave disabled. On cold miss, 429, unknown usage, change of policy, cancel/park or TTL uncertainty, stop warming. Record actual warmup tokens, cost, outcome, avoided-cost estimate and baseline control. Never send user data to a different provider for warming. OpenCode config examples are illustrative; validate pinned version before enabling. Native compaction/warming consumption may be included in cumulative session usage; reconcile to avoid double counting.

### 20.5 Usage normalization and sensitivity

Normalize per-request/turn/run observation with `source`, `externalEventId`, `scope`, `accountRef`, `modelId`, `sequence`, `mode=delta|cumulative`, `inputTotal`, `uncachedInput`, `cacheRead`, `cacheWriteByTtl`, `output`, `reasoningSubset`, `usageClass=work|review|coordination|compaction|warming|unknown`, `actualChargeMicros`, `estimatedChargeMicros`, `currency`, `provenance`, `confidence`, `observedAt`. Raw provider-inclusive input must not be added to cache reads again. When components cannot be disambiguated retain raw observation and known input total; ratios/estimates null or explicitly partial. For cumulative snapshots, store latest valid cumulative per exact source/run/epoch and derive deltas; decreasing counters require reset proof/new epoch, not negative usage. For overlapping Cezar and provider collector, correlate exact request/run IDs or designate authoritative source by field/scope; never sum overlapping records. Missing Cezar cache write splits may be unrecoverable; report lower/upper or unknown, not invented zero. Correct via append-only reconciliation adjustment. Include all children, retries, compaction and warming. Currency is USD for initial billing; unsupported currency not aggregated without versioned FX policy.

Offline scenario engine takes a fixed input/output mix and illustrative or verified rates. For fixed input `I`, output `O`, cache-read share `h`, cache write share `w` with `h+w<=1`, estimated cost is `I*((1-h-w)*rU + h*rR + w*rW)/1e6 + O*rO/1e6`. This is sensitivity analysis, not predicted workload transfer. A separate context reduction factor scales input only; output changes explicit. Compare (a) preserve existing reuse, (b) 90%, 80%, 50%, 0% input cache read, (c) reduce total input 20%/40% while keeping specified ratio, (d) model switch requiring cold handoff, (e) compaction/warmer overhead and break-even. For 0% use explicit no-write or write-heavy scenario as applicable. Historical CSV has aggregate tokens and no call tier knowledge; do not apply per-request pricing tiers to aggregate as a definitive bill. Fixtures use intentionally illustrative rates and no provider claim. `tools/cache_scenarios.py` is offline, reproducible and has no network, provider keys or personal data.

## 21. Context Intelligence contracts, data, and runtime API

Add migration with organization-scoped FKs and schema versions. Suggested tables: `context_blobs(org_id,digest,bytes_ref,visibility,created_at)`, `context_manifests(id,org_id,repo_id,plan_digest,role_version,policy_version,base_sha,manifest_digest,template_version,toolset_digest,created_at)`, `context_segments(manifest_id,ordinal,kind,blob_digest,source_ref,token_estimate,tokenizer_id)`, `session_bindings(id,workstream_id,attempt_id,adapter_instance,external_run_ref,external_session_ref,route_id,manifest_id,workspace_ref,base_sha,last_activity_at,observed_cache_status,status,lineage_parent_id)`, `checkpoints(id,session_id,revision,head_sha,body_ref,ack_cursor,created_at)`, `delivery_cursors(workstream_id,recipient_id,stream_id,contiguous_ack,version)`, `delivery_gaps`, `provider_cache_capabilities`, `context_events`, `cache_experiments`, `usage_reconciliations`. All mutable state uses version/fence checks; immutable blobs/manifests/checkpoints not overwritten. Unique active session binding per workstream writer; external IDs unique within adapter instance/account scope. Avoid unsafe assumption external session ID globally unique. Store context estimate and tokenizer version; do not claim token-accurate estimates for unknown provider. Add usage class, granularity, completeness and rate-card reference to existing ledger; use transactional uniqueness for source/epoch/sequence. Store short retention for raw redacted telemetry, long retention for aggregates and semantic audit; configurable export/delete subject to owner policy and records needed for active jobs.

Extend transport-neutral adapter via `capabilities.context`, optional `getSessionState`, `resumeWithDelta`, `requestCompaction`, `readContextEvents`, `setWarmingPolicy` only if supported; use existing start/resume/cancel primitives otherwise. `ExecutionIntent` contains workstream/attempt/fence, approved context manifest ref, route, base/workspace, budget reservation, sanitized initial packet or delta, checkpoint ref, expected session and allowed child count. `ResumeResult` distinguishes resumed same session, resumed cold/new session, unsupported, uncertain, quota and conflict. No speculative methods passed to Cezar; A0 maps exact native endpoints/CLI or rejects. `ContextEvent` types: manifest_composed, session_bound, session_resumed, session_cold_started, checkpoint_created, delta_delivered, delta_acknowledged, cache_observed, compaction_requested/completed/failed, warming_started/stopped/charged, route_evaluated, session_superseded, recovery_required. Use outbox/SSE cursor, correlation and fence from original spec. Schemas in `contracts/` are SEOS target contracts; A1 may refine with ADR but must preserve invariants.

New read routes: `GET /v1/workstreams/:id/context`, `/sessions`, `/checkpoints`, `GET /v1/context/manifests/:id`, `GET /v1/context/metrics`, `GET /v1/context/experiments`, `GET /v1/routes/:id/candidates`. Mutations `POST /v1/workstreams/:id/checkpoint`, `/compact`, `/session-switch`, `POST /v1/context/experiments`, `POST /v1/policies/:id/context`. All commands authenticated, scoped, idempotent, policy-checked; approval version/digest required when spending/risk/scope changes. Compact/switch enqueue safe-boundary work, return accepted not success; use SSE to report completion. Read routes redact raw contents by default; separate authorized evidence retrieval. Query filters repo/epic/model/account/time/task class/usage class/coverage, paginated. `GET /v1/context/metrics` returns weighted totals, observed coverage, nullable ratios, scenario vs actual indicators and source freshness. No public secrets, no arbitrary session-ID injection, no direct upstream URL from user (SSRF controls).

## 22. User-facing Context Intelligence surface (end-to-end)

Extend the standalone Command Center; no duplicate GitHub tracker or Cezar terminal. Route paths below are proposed app paths. Every action uses actual API result and approval gates; no fake progress percentages. Mock adapter is visibly labeled; unknown and estimated distinct. Default view is monthly portfolio with local timezone, actual vs scenario toggle, filtering and export.

| Screen | Required content | Interactions / states |
|---|---|---|
| `/economics/context` | input/cache read/write/output stacked totals; weighted input hit %; token coverage; cost and quota separated; per-model/repo/task breakdown; cold/warm/compaction overhead | filter/date range/export; drill to run; historical CSV baseline vs live; empty, partial, stale, unsupported |
| `/economics/context/scenarios` | editable rates, input reduction, cache ratio, output, warming/compaction overhead; projected cost and break-even | recompute offline from selected aggregate; save scenario separately from ledger; indicate hypothetical pricing and model quality assumptions |
| `/epics/:id` Context tab | decision timeline from canonical GitHub; manifest versions; dependency graph; current session/route per workstream; per-epic usage and evidence | click exact comment/PR; compare revisions; show material promotions only; no private raw chat by default |
| `/workstreams/:id/context` | manifest breakdown/size, stable vs changing segments, current branch, session lineage, last ACK, pending relevant events, context capacity with confidence, cache outcomes and compaction history | view authorized refs; request checkpoint/compaction; propose switch with impact; open Cezar session; display queued vs completed |
| `/agents/:id` | logical identity independent of model; active/parked reason; current assignment, session reuse status; inbox and unseen actions | send direct message, ACK, inspect handoff, promote material message to epic preview; cancel/pause follows policy |
| `/providers/:id` | capability matrix, rate card versions, plan quota/freshness, cache TTL/key support/unknown, model availability | probe with explicit budget approval; set allowed routes; rate update reviewed; configure warming experiment off by default |
| `/routes/:id` | all candidates, rejections, warm/cold forecast intervals, current context affinity, selected reason, required approvals | compare routes, approve permitted escalation; no budget bypass or hidden automatic switching |
| `/admin/context-policy` | scope budgets, compaction soft/hard thresholds, max event payload, retention, model switch hysteresis, warming disabled/caps | save versioned config with validation; preview effect; audit actor/version; emergency off |

Acceptance UI flow: owner imports historical aggregate, connects repo/Cezar with capability check, creates and approves epic, sees agent A and B work independently, B parks waiting contract; A sends direct message and publishes material handoff; B sees event but remains blocked until merge; merge triggers resume if compatible; UI shows same session lineage plus new delta, actual observed cache coverage/cost; quota exhaustion parks or requests approved switch; checkpoint preserves historical evidence; after completion, owner views cost/accepted workstream, compares scenario and exports aggregate. UI must continue to explain history if Cezar run disappears. Accessible keyboard/focus, responsive tables, labeled charts, error/unknown/permission states. No unsupported click action or zero pretending to be unknown.

## 23. Additional implementation gates and tests

Use previous A0–A10 plan plus C1/C2. Work orders in `workstreams/BUILD-ORDERS.md`, contract examples under `contracts/`, acceptance scenarios under `fixtures/`. A0 is a bounded spike; owner approves ADRs before feature implementation. C1 owns reusable context and session/cursor contracts; C2 owns cache-aware economics, routing cost forecasts and policy; A7 owns final scheduling/approval integration, not duplicate model ranking; A9 owns UI. A3 maps native Cezar capabilities and implements transport; A6 owns normalized usage, rates and reservations. No overlapping edits to shared interfaces without A1 contract revision. A2 transaction boundaries must be established before concurrent claims. Independent test/security reviewer owns acceptance evidence, not implementation scope. Agent instructions: read existing repo rules and this spec, claim only approved issue and paths, post claim to epic, communicate operationally via supported Cezar inbox, publish durable transitions and evidence, open draft PR, no merge or deployment. Use dry/mock mode first. Treat implementation instructions as spec, not authorization to spend, mutate repo, or connect credentials without owner approval.

| Test | Acceptance (in addition to E01–E20) |
|---|---|
| E21 Determinism | Same approved inputs rendered twice -> identical manifest bytes/digest despite clock/agent run changes; reordered source arrays according to declared ordering do not change stable prefix. |
| E22 Invalidation | Required role, toolset, plan or contract revision -> changed relevant digest; stale session cannot execute new scope without approval/reconciliation. |
| E23 Scoped context | Unrelated epic/file content excluded; referenced slice retrievable; mandatory safety/acceptance never dropped when budget exceeded. |
| E24 Delta | 100 historical events, 3 unseen relevant -> next resume receives only 3 and required revisions; ACK/gaps persist across restart; repeated delivery no duplicate wake. |
| E25 Native message | Parked agent receives one supported Cezar operational wake; material handoff promoted once to epic; dependency gate remains closed until authorized merge. |
| E26 Affinity | Compatible same-session route selected over marginally cheaper cold alternative under hysteresis; audit explains warm is forecast, not guarantee. |
| E27 Safety over cache | Warm route invalid under policy, security or scope -> reject and preserve approved evidence; no unauthorized routing. |
| E28 Usage schemas | Inclusive vs exclusive input, write tiers, reasoning subset, cumulative redelivery and missing splits -> expected totals/unknown and no double charge. |
| E29 Partial telemetry | Cezar cannot expose a write/read split -> unknown, coverage shown; collector overlap dedup; no false 100% ratio. |
| E30 Budget cold reserve | Warm forecast within cap but cold exposure exceeds cap -> deny metered dispatch; concurrent reservations tested. |
| E31 Compaction | Safe checkpoint before native compact; post-compact restores required acceptance/evidence and unseen message cursor; charge included; compaction failure parks. |
| E32 Idle | Parked for 30 minutes -> no inference/warming calls; deterministic reconciliation continues; event wakes once. |
| E33 Warming opt-in | Default off; test positive bounded active-pause experiment with mock rates; reject missing quota/budget/unknown TTL; stop on miss/park/cancel; all costs reconciled. |
| E34 Switch/recovery | Model/account changed or session lost -> cold handoff exact branch/head/checkpoint; old writer stopped; no cross-provider cache promise. |
| E35 Scenario | Historical aggregate exact totals and ratios; synthetic rate scenario changes read share and input scale independently; no scenario enters actual cash ledger. |
| E36 Context UI | Drill from model to epic/workstream/attempt, nullable metrics and freshness; scenario separated, context switch/compact authorization tested, accessible export. |
| E37 Long-horizon pilot | Matched sandbox task pairs at pinned commit with baseline vs optimized config; compare accepted outcomes, total/uncached input, cache reads, quality, metered cost and time; include all failures and coverage. |
| E38 Data isolation | Identical private manifest bytes in two organizations cannot be retrieved across scope or used as cross-tenant cache identifiers; redact sensitive epic output. |

Test methodology: deterministic unit/property tests of canonicalization, event ordering, costs and rounding; integration SQLite race/restart tests, mock Cezar/ GitHub fixtures and UI E2E; opt-in live Cezar pinned version plus dedicated sandbox GitHub repo. Default CI never spends tokens. Include synthetic stale/missing TTL, unsupported controls, replay after crash, 429, partial cache writes, unknown billing. Fixture ledger records use test-only rates. Release gate: E01–E36/E38 pass in mock/replay; A0 required real capabilities verified; E37 pilot with explicit small spend and human review. Initial pilot goals (not release promises): zero idle inference by default; at least 20% fewer total processed input tokens per accepted matched workstream where redundant retrieval existed, no material acceptance/quality regression, lower metered or quota burden, transparent coverage. Do not require >94.82% cache hit as hard gate: a lower ratio and smaller total workload can be better. If live route fails to report cache splits, mark feature degraded and do not claim savings. Review sample size and avoid statistically unsupported performance conclusions. Roll back feature flags independently of legacy SEOS.

## 24. Pilot runbook, implementation handoff, and verification sources

1. Install pinned Cezar and approved native harnesses on sandbox worker, use mock mode and secret-free test repository. Validate provider auth/account choice, sandbox, no auto-paid overflow, exact supported message/event/resume/compaction capabilities and telemetry. Record pinned commits and license inventory in ADR.
2. Connect existing ChatGPT/Claude/OpenCode Go only using authorized native login or documented API/service credentials. Provider subscription limits/allowed automation may differ. Proposed $50 fixed + up to $50 optional metered cap reflects owner's stated $100 budget; verify plans and account settings. Do not cancel existing service or purchase anything automatically. Start with paid routes disabled. Confirm emergency stop, cache warming off, no main push/merge/deploy permissions.
3. Run a paired low-risk bugfix/feature task at identical baseline SHA using one supported model/harness route. Baseline: ordinary bounded session; optimized: same useful task and criteria, deterministic scoped context + delta/resume. Do not intentionally create wasteful baseline. Record input/output/read/write, cost (actual vs equivalent), elapsed time, native quota changes if available, test evidence and human acceptance. Repeat across task sizes; order randomization and cold/warm cohort isolation when possible, within authorized budget.
4. Run multi-agent epic: shared contract A, downstream B waiting on merge, independent C; direct Cezar inbox Q&A; checkpoint/promotion to epic; resume B after verified merge; observe route and usage. Test quota exhaustion using mock before real spending. Restore backup/reconcile with no duplicate jobs. Owner reviews costs and acceptance before rollout to Launch & Own or Little Sprouts.
5. Tune based on completed work: if stable session has low read coverage, inspect supported toolset/prefix changes, provider model/routing, TTL, compaction and event payload; if cache hit high but total input growing, reduce redundant log/context retrieval and compact safely. Batch useful updates, not speculative idle keepalives. Prefer small independent workstreams with long-lived compatible sessions for actual implementation, short deterministic coordinator events, and compact handoff when changing model. Do not reuse one giant conversation across unrelated issues. Review weekly cost per accepted outcome rather than token vanity metrics.

Sources verified on December 1, 2026 for cache-related capabilities (pin exact version at A0; documentation is not proof of integration):
- [OpenCode warming](https://opencode.ai/docs/warming/), [compaction](https://opencode.ai/docs/compaction/), [Console harnesses](https://opencode.ai/docs/console/harnesses/), [models/cache settings](https://opencode.ai/docs/models), [config](https://opencode.ai/docs/config/). Native warming is optional and consumes real requests; compaction is lossy; documented stable session routing may improve reuse.
- [OpenAI API prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching), [Claude prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching), [Claude pricing](https://platform.claude.com/docs/en/about-claude/pricing), [DeepSeek context caching](https://api-docs.deepseek.com/guides/kv_cache/). Provider-specific documentation must not be generalized across API, gateway and subscription routes.
- [Cezar technical reference](https://github.com/open-mercato/cezar/blob/main/docs/reference.md), [agent event protocol](https://github.com/open-mercato/cezar/blob/main/AGENT_PROTOCOL.md). The documented protocol includes cache-related fields whose persistence may vary; verify collector coverage rather than assuming full accounting.
- Owner Cursor CSV: aggregate baseline reproduced locally; raw export not shipped. No live provider calls, integration testing, deployment or repo modifications performed for this specification.

Build pack README, machine-readable dependency plan, work orders and fixtures are companion artifacts. This document is the governing spec; examples in companion files are target contracts and test vectors, not working implementation. Resolve upstream discrepancies at A0 and record owner-approved ADR before changing normative scope. The product must be usable without Cezar in mock/degraded mode and must permit future execution adapters; do not clone native functionality without a demonstrated gap.
