# ADR 0001 — SEOS V2 A0 feasibility (go / no-go)

**Status:** Accepted (owner-directed launch via `/goal` on 2026-12-01)  
**Date:** 2026-12-01  
**SEOS HEAD (A0 pin):** `cfad86cd3f91c65337a4251d734bc9af6d97c556`  
**Spec:** `docs/specs/seos-v2/SEOS-V2-MASTER-SPEC.md` v0.2

## Decision

**GO for mock-first V2 implementation.** Live Cezar and live paid provider probes remain **blocked** until a pinned Cezar release is available and an explicit spend budget is approved. Default CI and local launch use `adapter-mock` only (`SEOS_V2_MODE=mock`).

## Capability matrix

| Capability | Status | Evidence / notes |
|---|---|---|
| Existing SEOS CLI / Context Engine / Cursor path | **verified** | `npm test` green at pinned HEAD; cursor-only remains default |
| Control-plane legacy JSON queue | **verified** | `packages/control-plane` serves `/healthz` + `/v1/jobs`; non-transactional claims (known gap) |
| Cezar HTTP `/api/v1` start/lookup/resume/cancel | **unknown** | No Cezar binary/repo present on build host; do not guess endpoints |
| Cezar native root/child inbox + wake | **unknown** | Requires pinned release probe |
| Cezar usage (cache read/write, reasoning, cumulative) | **unknown** | Mock emits fixture-shaped observations only |
| Cezar session compaction / warming controls | **unsupported (default OFF)** | Spec default; mock rejects warming when parked |
| Cezar public auth | **unsupported** | Spec: bind private; SEOS perimeter auth required |
| GitHub App webhooks / Projects V2 | **degraded mock** | Fixture adapter for E01/E02/E08/E15/E17; live sandbox later |
| SQLite WAL control plane | **to implement** | Required before concurrent claims (A2) |
| Owner aggregate baseline in repo | **allowed (sanitized)** | Pack fixtures only; no raw CSV/secrets |

## Go / no-go by integration

| Integration | Verdict |
|---|---|
| Mock runtime + SQLite control plane + contracts | **GO** |
| Console against mock API | **GO** |
| Live Cezar adapter | **DEFERRED** — unavailable on host; not required for sandbox |
| OpenCode managed sandbox runtime | **GO (owner 2026-12-01)** — pin `opencode v2.3.0`; free routes only until E37 budget |
| Live provider spend / E37 pilot | **NO-GO** without explicit budget |
| Auto-merge / auto-deploy | **NO-GO** (hard product rule) |

## Threat model (A0 slice)

- Untrusted issue/PR content must not override budget, auth, or secret policy.
- Cezar cockpit must never be exposed publicly; SEOS authenticates its own API.
- Fail closed on uncertain launch (`launch_unknown`) — never blind retry.
- Public epic comments: sanitized summaries only.

## E19 baseline

Legacy consumers remain on Cursor/`cursor-only` and existing labels. Managed V2 mode is **opt-in** (`managed` epics / `SEOS_V2_ENABLED=1`). No duplicated automation when V2 is off.

## Follow-ups (2026-12-01 progress)

1. When Cezar is available: follow `docs/specs/seos-v2/CEZAR-PIN-CHECKLIST.md`, pin exact version, record redacted request/response examples, re-run matrix. **Still unavailable** on build host.
2. **Final SEOS + Cezar spending matrix — ACCEPTED (2026-12-01):** `owner-budget-policy.json` v3. OpenCode Go (GLM 5.3, DeepSeek Flash) **$10** + Claude Pro (Sonnet/Opus 5.5) **$20** + ChatGPT Plus (GPT-6.2 / Codex) **$20** = **$50 floor**. Optional Amazon Bedrock Ergo **$0–$20** + metered API reserve **$0–$30** → **$50–$100**. VS Code and SEOS + Cezar free.
3. **OpenCode managed sandbox — ACCEPTED:** pin `opencode v2.3.0`. Default `SEOS_V2_MODE=opencode` with free route `opencode/big-pickle` enabled. Cezar remains the intended free execution/comms layer when available; deferred on this host (stub only).
4. **Bedrock / Ergo:** monthly subcap **$20** approved, routes still **OFF** until AWS account verification clears. Account `771822148336`, profile `bedrock`, `us-east-1`. Verification normally under 2 hours; if stuck, `aws-verification@amazon.com`. Then enable one route explicitly.
5. **E37 first live slice:** ≤**$5** out of the $20 Bedrock subcap until admission hard-stop is proven; remainder stays reserved. Dry harness: `npm run pilot:v2:dry`. Complex implementation → Amazon Ergo / Bedrock per owner matrix; everyday roles stay on OpenCode Go / existing subs.
