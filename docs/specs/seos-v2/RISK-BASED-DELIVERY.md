# Risk-based delivery and exact-head merge

DeepSeek remains the cheap default. The scheduler classifies approved task text, title and scope: integration, lifecycle or explicitly complex tasks have a GLM floor; authorization, tenant isolation, consent, rollback, resource deletion and provisioning have a Sol floor (an already-selected Claude/Codex model is retained). This is a deterministic heuristic, not proof that a task is safe. Saved matrix choices still apply except where the floor raises them. Existing queued/running jobs are unchanged; no new paid provider is authorized.

P0 or blocking P1 security findings immediately jump to the strong escalation step. Environment and merge-conflict events do not count as implementation defects; existing repair caps still apply.

Both V2 auto-merge paths require the latest accepted review, its full SHA, the correct PR repository, and matching current GitHub HEAD. The GitHub merge PUT sends the expected SHA, so a concurrent push cannot merge unreviewed content. A stale/missing approval fails closed; request a fresh review. Manual GitHub merges are not prevented by the application: configure branch protections/rulesets separately. No existing merged PR is reverted by this change.

Verification-first streams now request adversarial public-entry-point tests. A risk brief asks implementers to identify invariants and avoid unsafe substitutes. Existing owner-approved learning rules and deterministic repo profiles remain in force. Engineering intelligence counts actual recorded approvals separately from merged work and exposes API-equivalent cost per approved stream.

## Follow-up / acceptance checklist

- [x] P0 SHA-bound auto-merge in both routes and board sync; reject missing/stale review, incorrect repo, merge response without merged=true.
- [x] P0 conservative risk-based floor and immediate security escalation.
- [x] P1 adversarial verification-author and implementation prompts.
- [ ] P1 architect-generated, owner-approved decomposition of oversized workstreams before dispatch (do not silently mutate an approved plan or its scope locks).
- [ ] P1 durable, independently authored executable contract tests for high-risk streams before dispatch.
- [ ] P2 cross-workstream recurring defect fingerprints and model-specific approval/cost dashboard.
- [ ] P0 integration tests for both auto-merge callers, provider race behavior and live deployment validation; unit coverage added for the shared gate.
- [ ] Review Launch & Own #277, #253 and #278 separately; a historical merge is not a verified approval.

Validation: run npm test and npm run test:v2 in CI; the connector-only authoring environment cannot execute repository tests. This is a draft implementation slice, not approval to deploy or merge.
