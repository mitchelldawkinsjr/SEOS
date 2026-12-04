# Agent efficiency: contracts, gates, reviews, matrix, metrics

First slice of the *SEOS Agent Efficiency & Continuous Engineering Improvement* epic.
It covers P1 (acceptance contracts), P2 (deterministic pre-review gate), P3 (structured review),
the model matrix, and the first P7 Engineering Intelligence panel. P4–P6 and P8 are not built yet.
Their contracts are defined here so later work fits them.

## Terms (do not mix these up when reading metrics)

| Term | Meaning | Where it lives |
|---|---|---|
| Workstream | One planned unit of work (a plan entry, a child issue) | `workstreams` |
| Attempt | One claim of a workstream by a worker (unique correlation id) | `attempts` |
| Provider request / run | One agent CLI invocation inside an attempt. The gate's fix pass is a second run in the **same** attempt | worker result `usage` (summed) |
| Review cycle | One reviewer verdict on the implementer's PR | `review_verdict` events |
| Session | A provider conversation that can be resumed (P4; not instrumented yet, shown as unknown) | — |
| Cache reuse | Provider-reported cached input tokens | `usage_observations.cacheRead` |
| Subscription consumption vs API-equivalent | Subscriptions are a fixed monthly cost. API-equivalent is a rate-card **estimate** and never a charge | Economics page |

## P1: acceptance contracts

- `Acceptance:` lines in an epic milestone become `AC-nnn` blocking criteria in the seeded plan.
  They are part of the plan digest the owner approves, so an agent cannot change them.
- Full contract schema: [`contracts/acceptance-contract.schema.json`](contracts/acceptance-contract.schema.json).
  `validateAcceptanceContract` returns every violation: missing verification command, invalid or
  overlapping paths, self-dependency, duplicate ids. `acceptanceContractDigest` excludes the `approval` block.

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

## P3: structured review result

Reviewers write [`contracts/review-result.schema.json`](contracts/review-result.schema.json) to
`.seos/review.json`. The previous unstructured format is still accepted.
- `reviewed_commit` must be the PR head that was checked out. Approving any other commit is invalid.
- Approval requires `coverage_complete`, every owned criterion `passed`, and no open blocking finding.
- Every blocking finding needs `problem`, `expected`, `verification`, and either a `criterion` or a `basis`
  (`defect` / `security` / `policy`).
- `changes_requested` with only non-blocking suggestions and all criteria passed is treated as **approve**.
  Optional improvements never block.
- An invalid structured result is **never an approval**. It fails the reviewer run (`no_verdict`) and is retried.
- Re-reviews get the previous findings and must keep their ids (`verified` / `reopened`). This makes
  repeated blockers countable.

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
| Session reuse | unknown until P4 |
| Repeat reasons | `blocker` / rejected `review_verdict` events by code: review changes, failed checks, integration, environment, allowance, no-change, specification, launch/provider |
| Accepted per $100 API-eq | accepted streams ÷ (Σ estimated API-equivalent ÷ $100). An estimate, never a charge |

Usage rows are de-duplicated on `external_event_id`, so repeated telemetry cannot inflate totals.
