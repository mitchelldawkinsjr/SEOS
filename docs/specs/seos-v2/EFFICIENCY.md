# Agent efficiency: contracts, gates, reviews, matrix, metrics

The *SEOS Agent Efficiency & Continuous Engineering Improvement* epic, P1–P8: acceptance
contracts and gate-proven criteria (P1/P2), the No-LLM pre-review gate (P2), structured review (P3),
session resume (P4), deterministic escalation (P5), context manifests (P6), the Engineering
Intelligence panel (P7), the owner-approved learning loop (P8), and the model matrix. CI runs on
every SEOS pull request (`.github/workflows/ci.yml`).

## Terms (do not mix these up when reading metrics)

| Term | Meaning | Where it lives |
|---|---|---|
| Workstream | One planned unit of work (a plan entry, a child issue) | `workstreams` |
| Attempt | One claim of a workstream by a worker (unique correlation id) | `attempts` |
| Provider request / run | One agent CLI invocation inside an attempt. The gate's fix pass is a second run in the **same** attempt | worker result `usage` (summed) |
| Review cycle | One reviewer verdict on the implementer's PR | `review_verdict` events |
| Session | A provider conversation that can be resumed (P4) | `session` events |
| Cache reuse | Provider-reported cached input tokens | `usage_observations.cacheRead` |
| Subscription consumption vs API-equivalent | Subscriptions are a fixed monthly cost. API-equivalent is a rate-card **estimate** and never a charge | Economics page |

## P1: acceptance contracts

- `Acceptance:` lines in an epic milestone become `AC-nnn` blocking criteria in the seeded plan.
  They are part of the plan digest the owner approves, so an agent cannot change them.
- Full contract schema: [`contracts/acceptance-contract.schema.json`](contracts/acceptance-contract.schema.json).
  `validateAcceptanceContract` returns every violation: missing verification command, invalid or
  overlapping paths, self-dependency, duplicate ids. `acceptanceContractDigest` excludes the `approval` block.

### Acceptance criteria proven by the gate

Give an `Acceptance:` line a command and the worker proves it, no manual tick:

```
- [ ] Acceptance: operator can qualify a lead offline (verify: `npm run smoke:qualify`)
```

The command is stored in the plan the owner approves (`acceptanceChecks` on the stream that owns
the criteria), never read from the agent's branch. The gate runs it after the repo profile; a failure
is a defect like any other check. When that stream merges and its latest verification passed the
criterion, the milestone counts it as accepted. Lines without `verify:` still need the epic box ticked.
Anyone who can edit the epic issue can change the command before the plan is seeded, so review the
commands in the draft plan before approving it.

## P2: pre-review verification gate (No LLM)

Add `.seos/verify.json` to the **default branch** of a target repo:

```json
{
  "schema_version": 1,
  "commands": [
    { "name": "deps", "run": "npm ci --prefer-offline", "setup": true },
    { "name": "test", "run": "npm test", "timeout_s": 900 }
  ]
}
```

After an implementer run, the worker:
1. Commits the agent's changes locally and runs the commands in the worktree with `/bin/sh -c`.
   The environment is minimal (`PATH`, `HOME`, locale, `CI=1`); tokens and API keys are not passed through.
2. Reads the profile from the base branch, never the agent's copy, so an agent cannot weaken its own gate.
3. Classifies each command:
   - exit 0 → `passed`
   - other non-zero → `defect`
   - exit 126/127, timeout, failure to start, or a failing `setup` step → `environment`
4. On a `defect`: gives the agent one fix pass in the same attempt and worktree, with only the failing
   output (`SEOS_V2_VERIFY_RETRIES`, default 1). If it still fails, the branch is pushed but **no PR is
   opened, so no reviewer is dispatched**. The next attempt starts from that branch with a `FIXUP` prompt
   that contains the failing commands.
5. On an `environment` failure: the workstream parks in `waiting_human`. Another agent run or a stronger
   model cannot fix a missing tool.
6. Records one `verification` event per launch (idempotent), with status, commit SHA, exit codes,
   durations and output tails. Reviewers see the evidence and are told it is stale if HEAD moved.

Without a profile, the gate status is `not_configured` and behavior is unchanged (opt-in per repo).
To disable the gate on a worker, set `SEOS_V2_VERIFY=0`.

### Repository policy: bans, boundaries, deprecated code, comments

The gate runs the repo's policy **before** its commands, on the lines the change **adds** relative to
the base branch. Existing code is never blocked; new copies of bad patterns are. Both files are read
from the base branch. Schema: [`contracts/repo-policy.schema.json`](contracts/repo-policy.schema.json).

```jsonc
// .seos/bans.json
{ "schema_version": 1,
  "patterns": [{ "id": "no-useeffect", "regex": "useEffect\\(", "paths": ["src/product/**"],
                 "message": "Use the framework's data hooks instead of useEffect." }],
  "imports":  [{ "from": "apps/web/**", "deny": ["apps/api/**", "@acme/api/**"],
                 "message": "The web app talks to the API over HTTP, not imports." }],
  "comments": { "enabled": true, "exclude": ["**/test/**"] } }
// .seos/deprecated.json
{ "schema_version": 1,
  "paths":   [{ "path": "src/legacy/**", "message": "src/legacy is frozen: build in src/core." }],
  "symbols": [{ "name": "oldFetch", "message": "Use fetchJson from src/core/http." }] }
```

- **patterns**: a regex on added lines, optionally limited to some paths.
- **imports**: relative specifiers are resolved to repo paths; package specifiers are matched as written.
- **deprecated**: no new files under the path, no new imports of it, and no new uses of the symbols.
- **comments**: added comments that defend a workaround or silence a check (`hack`, `workaround`,
  `TODO`, `FIXME`, `eslint-disable`, `@ts-ignore`…) fail with "fix the root cause". Explanatory
  comments are fine.

- **runtime** (`"runtime": { "paths": ["apps/**", "migrations/**"] }`): applies to streams whose
  requirement must run (`deliverable: runtime`). The change must add code under those paths, outside
  docs, contracts, fixtures and tests (`NOT_RUNTIME`). Without the section, the stream's own scope is
  used. This blocks the "contract + fixture + offline check" shape that closed lead-engine's V2
  milestones without building anything. The gate reports it as the `runtime-change` result.

A violation is a `defect`: the agent gets the file, line, rule and message as its fix-up. An unreadable
policy file is `environment`. CI runs the same check on every SEOS PR (`scripts/check-policy.mjs`).
SEOS's own policy (`.seos/bans.json`) enforces package boundaries: the console is an HTTP client,
adapters are leaves, core sits below the control plane, and contracts stay pure.

### Proof artifacts: review the proof, not the diff

- **Command artifacts:** a `verify.json` command may list `"artifacts": ["proof/**"]`. Matching files are
  moved out of the worktree straight away, so they can never be committed to the PR branch.
- **Feature proof:** used by runtime streams. `.seos/feature-map.json`
  ([schema](contracts/feature-map.schema.json)) names user-facing features
  (`FT-inbox` → `/leads`, expected text). The gate starts the app, opens each feature in headless
  Chromium (Playwright), and saves a screenshot.
  - An HTTP error, console error, page error or missing text is a `defect`.
  - An app that never serves is a `defect`.
  - A missing start tool (exit 126/127) or a missing browser is `environment`. Install the browser with
    `npx playwright install chromium`.
- **Publishing:** when the gate passes, proof is committed to `refs/heads/seos-proof/<branch>` using a
  throwaway index (the PR branch is untouched) and pushed. `SEOS_V2_PROOF_PUSH=0` keeps it local.
- **PR body:** a "Proof" section with gate results, acceptance checks, and inline screenshots.
- **Verification event:** records artifact digests and the proof commit.
- **Reviewers** get "PROOF FIRST" links and judge each criterion against them before reading the diff.
- **Acceptance lines** that mention `FT-…` ids carry them as `features` on the criterion.

### Verification first: tests before features

When a milestone has acceptance criteria and runtime work, the seeder adds one **Verification author**
stream (GLM 5.3; escalates like implementation). It runs after the app scaffold and before every
runtime slice.

- It writes the tests that prove each criterion, named by AC id, skipped/todo so repo checks stay green.
  It writes no feature code.
- It tests through public entry points and prefers property-based tests (fast-check) for pure rules
  such as qualification, scoring and parsing.
- Its scope is test folders only.
- Runtime slices are told to enable the tests they satisfy and never weaken them.
- The acceptance owner is still the last non-test implementer.

The panel shows **verification token share**: review plus verification-author tokens ÷ all tokens with
a known class. Gate fix passes are summed into their implementer launch, so they count as work.

## P3: structured review result

Reviewers write [`contracts/review-result.schema.json`](contracts/review-result.schema.json) to
`.seos/review.json`. The previous unstructured format is still accepted.
- `reviewed_commit` must be the PR head that was checked out. Approving any other commit is invalid.
- Approval requires `coverage_complete`, every owned criterion `passed`, and no open blocking finding.
- Every blocking finding needs `problem`, `expected`, `verification`, and either a `criterion` or a `basis`
  (`defect` / `security` / `policy`).
- `changes_requested` with only non-blocking suggestions and all criteria passed is treated as **approve**.
  Optional improvements never block.
- An invalid structured result is **never an approval**. A missing file or a format mistake
  is handed back once to a provider-verified resumable reviewer session to correct. The correction
  must be a structured result for the full, exact PR head. An approval may be repaired only when its
  original schema-v1 result already identifies that exact full commit, has unambiguous valid evidence,
  and the only validator errors concern a malformed check hint. All original evidence other than the
  specific malformed hints must be preserved, including any valid hints. Duplicate JSON keys make
  any corrected result invalid, even a rejection. Missing, unreadable or ambiguous original verdicts cannot become
  approvals, and unsupported or unverified sessions get a fresh review.
  If that doesn't give a valid result, or the approval is not
  supported by its own criteria, findings or commit, the reviewer run fails (`no_verdict`) and is retried. A correction
  never turns a rejection into an approval.
- Re-reviews get the previous findings and must keep their ids (`verified` / `reopened`). This makes
  repeated blockers countable.

## P4: session resume

Each implementer launch records a `session` event (provider session id, model, worker, context
manifest id). When the next attempt is a fix-up (failed checks or a rejected review) and the model is
unchanged, the intent carries `resumeSession` and a delta-only `resumePrompt`. The worker continues that
session only if it is the machine that holds it (same worktree path); otherwise, or if the provider
refuses the resume, it starts cold with the full prompt. Rate limits are reported, not retried cold.
Resume flags: Claude `--resume <id>`, OpenCode `-s <id>`, Codex `exec … resume <id>` (the Codex flag
order is not yet checked against a live CLI; a refusal falls back to cold).

## P5: escalation (No LLM)

Counted per implementer stream since the last owner resume: failed repo checks and rejected
(non-conflict) reviews. Environment failures, rate limits and merge conflicts never count.

| Signal | Action |
|---|---|
| 2 defects, or the same blocking finding id raised twice | one step up: DeepSeek Flash → GLM 5.3 → Sonnet 5.5 (`escalation` event) |
| `SEOS_V2_ESCALATION_PARK_AFTER` defects (default 4) | park `waiting_human`, blocker `escalation_exhausted`; resuming gives a fresh budget |

Reviewers are never escalated by this rule. A changed model never resumes the old session.

## P6: context manifests

Every launch intent carries a `contextManifest` built with `buildManifest`: S0 owner-approved lessons,
S1 the stable task prompt, D1 the fix-up delta, each with a digest and byte size. Stable segments come
first so provider prefix caches can reuse them; the S1 digest stays the same across attempts of a stream.
The manifest id is recorded on the `session` event.

## P8: learning loop (No LLM analyst): fix the code, not the prompt

Every correction should end up as a deterministic check, not as one more line of instructions.

- Reviewers add `check_hint` (`ban`, `boundary`, `deprecated`, `verify_command`, `type`, `test`,
  or `prose`) to blocking findings: the check that would have caught the problem.
- `POST /v1/learning/analyze` (or "Analyze recent runs" on Economics) groups blocking findings by
  repo and check. A check raised on 2+ different streams becomes a **check proposal**.
- Approving a check proposal drafts an epic with a one-stream plan (`CHK` + reviewer) that adds the
  check to the repository: `.seos/bans.json`, `.seos/verify.json`, a type or a test. You still approve
  that plan. Approved checks never reach prompts.
- Repeat reasons (3+ occurrences, 25%+ share) still produce fixed-wording **prose** proposals, for
  judgment calls only. At most 5 approved prose rules reach prompts (newest first).
- Owner-targeted proposals are advice for you.
- Decisions go through `POST /v1/lessons/:id/decision`. They are append-only, and repeating the same
  decision is a no-op. `POST /v1/lessons` refuses the reserved kinds.
- The LLM learning-analyst role in the matrix is still not scheduled.

## Model matrix

| Role | Model | Chosen when |
|---|---|---|
| Routine reviewer | GPT-6.2 Sol | default for reviewer streams |
| Complex reviewer | Sonnet 5.5 | reviewer of a stream that owns acceptance criteria or scaffolds an app (`tier: "complex"`); `SEOS_V2_REVIEWER_FALLBACK` applies |
| Daily implementation | GLM 5.3 | runtime streams |
| Routine implementation | DeepSeek Flash | doc/contract-deliverable streams (`tier: "routine"`) |
| Verification runner | No LLM | worker gate above |
| Dispatch engine | No LLM | control-plane scheduling |
| Learning analyst | GPT-6.2 Sol | `learning-analyst` role (nothing schedules it yet) |

Architects (Sol/Astra), the coordinator (DeepSeek Flash) and complex autonomous (Ergo, off) are unchanged.
Tiers are set by the seeded plan and can be edited in the draft before approval. SEOS does not guess complexity.

## Engineering intelligence (`GET /v1/intelligence[?epicId=]`)

Computed by `computeIntelligence` from recorded rows only. `null` means unknown and is shown as "unknown", never 0.

| Metric | Definition |
|---|---|
| First-pass acceptance | Implementer streams whose first non-conflict review approved ÷ streams reviewed |
| Attempts / workstream | Implementer `attempts` rows ÷ implementer streams with ≥1 attempt (reviewer attempts excluded) |
| Repeated blockers | Blocking finding ids raised again in a later rejected review of the same stream ÷ blocking findings (structured reviews only) |
| Gate compliance | `passed` ÷ (`passed` + `failed` + `env_failed`) verification events |
| Cache hit rate | Σ cacheRead ÷ Σ inputTotal over observations reporting both (org-level only) |
| Session reuse | fix-up launches that resumed their session ÷ fix-up launches (unknown until one runs) |
| Escalations | `escalation` events (model step-ups) |
| Revert rate | merged SEOS PRs later reverted on the base branch ÷ merged SEOS PRs. Workers scan 180 days of base history for GitHub revert messages (`Revert "Merge pull request #N…"`, `(#N)`, `Reverts o/r#N`). Unknown until the first scan |
| Post-merge fix rate | merged SEOS PRs whose files a later fix touched within 14 days ÷ merged SEOS PRs. Workers read the base branch's first-parent history: merges (`Merge pull request #N` + title, or squash `title (#N)`), and fixes are titles starting `fix`/`hotfix`/`bugfix`. Unknown until the first scan |
| Repeat reasons | `blocker` / rejected `review_verdict` events by code: review changes, failed checks, integration, environment, allowance, no-change, specification, launch/provider |
| Accepted per $100 API-eq | accepted streams ÷ (Σ estimated API-equivalent ÷ $100). An estimate, never a charge |

Usage rows are de-duplicated on `external_event_id`, so repeated telemetry cannot inflate totals.
