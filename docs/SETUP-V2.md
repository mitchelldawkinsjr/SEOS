# SEOS V2 local setup (mock-first)

## Prerequisites

- Node 20+
- Python 3 (pack integrity check only)

## Launch

```bash
npm install
npm run start:v2
# separate terminal:
cd packages/console && npm run dev -- --port 5174
```

Control plane: `http://127.0.0.1:8787`  
Command Center: `http://127.0.0.1:5174`  
Auth header: `Authorization: Bearer dev`  
Health: `GET /healthz` → `{ "v2": true }`  
Doctor: `GET /v1/doctor`

## Verify (mock path)

```bash
npm run verify:v2
```

## Remaining

1. **Bedrock/Ergo** — deferred (AWS access). First paid E37 slice ≤$5 after admission proof.
2. **Cezar mode flip** — keep `SEOS_V2_MODE=opencode` until `CEZ_DRY_RUN=0` + `modeFlipReady: true`.

A10 owner approval: **signed 2026-12-01** (`docs/specs/seos-v2/A10-OWNER-APPROVAL.md`).

Owner matrix runtime (mode `opencode`): OpenCode Go + Claude Pro (Claude Code CLI) + ChatGPT Plus/Codex by role.

## Live OpenCode

```bash
SEOS_V2_MODE=opencode SEOS_V2_OPENCODE_LIVE=1
# Auto-admit ready workstreams (default on). Disable with SEOS_V2_SCHEDULER_AUTO=0.
SEOS_V2_SCHEDULER_AUTO=1
SEOS_V2_SCHEDULER_INTERVAL_MS=15000
# Heavy CLI work on an attached Mac (recommended). VPS-only CLIs: SEOS_V2_EXECUTION=local
SEOS_V2_EXECUTION=remote

# On your Mac (separate terminal), after VPS is up:
#   export CONTROL_PLANE_URL=http://82.25.91.63:8788
#   export CONTROL_PLANE_TOKEN=...
#   export SEOS_WORKER_REPOS=mitchelldawkinsjr/360web-lead-engine:$HOME/Projects/360web-lead-engine
#   bash scripts/start-mac-worker-v2.sh

npm run pilot:v2:opencode
```

## Cezar matrix

```bash
CEZAR_BASE_URL=http://127.0.0.1:4321 npm run probe:cezar
```

## GitHub assets

- Sandbox: [mitchelldawkinsjr/seos-v2-sandbox](https://github.com/mitchelldawkinsjr/seos-v2-sandbox)
- Portfolio Project: [SEOS V2 #3](https://github.com/users/mitchelldawkinsjr/projects/3)
- Deploy: [`docs/DEPLOY-V2.md`](DEPLOY-V2.md)
- Owner pack: [`docs/specs/seos-v2/A10-OWNER-APPROVAL.md`](specs/seos-v2/A10-OWNER-APPROVAL.md)

## Wire a new managed repo

```bash
# labels + ingest workflow + CONTROL_PLANE_* secrets + webhook
npm run repo:wire:v2 -- owner/repo

# also label an existing issue (triggers ingest → draft epic)
npm run repo:wire:v2 -- owner/repo --issue 1
```

Defaults pull `CONTROL_PLANE_TOKEN` / `GITHUB_WEBHOOK_SECRET` from the VPS `/opt/apps/seos-v2/.env` and point `CONTROL_PLANE_URL` at `http://82.25.91.63:8788`. Override with env if needed.

## GitHub Projects projection (optional)

```bash
SEOS_V2_GITHUB_LIVE=1
SEOS_V2_GITHUB_PROJECT_OWNER=mitchelldawkinsjr
SEOS_V2_GITHUB_PROJECT_NUMBER=3
# plus GITHUB_TOKEN / GH_TOKEN with `project` + `repo` scopes, and GITHUB_WEBHOOK_SECRET
```

- `GET /v1/github/project` — project meta + field map  
- `POST /v1/github/project/sync` — `{ "epicId" }` or `{ "githubIssueRef": "owner/repo#n" }`  
- `POST /v1/github/project/reconcile` — returns Ready **scheduling requests** only (never approvals)

`SEOS Gate=Ready` on the board requests a schedule tick; plan/spend approval still happens in SEOS.

### Milestones: plan → review → run

Epic page in the console → **Milestones** panel (API: `GET /v1/epics/:id/milestones`):

1. Each `### Mn — title` section of the epic objective is listed as Done / Running / Plan drafted / Not started; the next one is flagged.
2. **Plan Mn** drafts a plan: one implementer per unchecked bullet (Acceptance bullets become the reviewers' checklist), each with a reviewer.
3. Edit each stream's scope globs (disjoint folders run in parallel; overlapping scopes run one at a time) and the order (`A > B`), then **Save draft**.
4. **Approve & run** approves that digest, creates the work threads and starts the workers.

When the last implementer of a milestone merges (webhook or the board sync's PR poll), the next milestone's plan is **drafted** for review. Set `SEOS_V2_MILESTONE_AUTO_APPROVE=1` to approve and run it automatically instead.

### Review loop (automatic)

Each reviewer stream reviews its implementer's PR (plan `reviewsKey`):

1. The worker checks out the PR head (detached, throwaway) and runs the reviewer there; the agent writes `.seos/review.json` (`approve` | `request_changes`, summary, findings).
2. The worker posts the verdict as a PR review comment with the reviewed SHA. GitHub won't let the PR author approve their own PR, so it is a comment review, not an approval.
3. **approve** → PR marked ready for review (out of draft), implementer `awaiting_merge` (board: Review until you merge).
4. **request_changes** → implementer `changes_requested`: the scheduler re-runs it on the same branch with open blockers, their verification steps and missing acceptance evidence in its prompt. The first rejected review moves Flash work to the GLM escalation row and work already on the higher tier to the stronger row. The reviewer checks the new head. `SEOS_V2_MAX_REPAIRS` allows one automatic repair by default, after which a further rejection moves the stream to `waiting_human`.

### Steward agent (optional)

By default only a human can resume a parked stream, grant a fixup after the repair limit, or change a stream's scope. To let one named agent (for example an external watcher) unstick streams, set:

```bash
SEOS_V2_STEWARD_ACTORS=agent:steward   # comma-separated; each name must start with "agent"
SEOS_V2_STEWARD_MAX_FIXUPS=1           # steward fixup grants per stream (default 1)
```

A steward can:

- **Resume** a `waiting_human` stream (`POST /v1/workstreams/:id/resume`), except one the owner paused (`paused`), one whose escalation ran out (`escalation_exhausted`), or one parked by the repair limit (that goes through allow-fixup).
- **Allow a fixup** after the repair limit (`POST /v1/workstreams/:id/allow-fixup`), up to `SEOS_V2_STEWARD_MAX_FIXUPS` per stream; after that the owner decides.
- **Widen scope** (`POST /v1/workstreams/:id/scope` with `{ "globs": [...], "reason": "...", "actor": "agent:steward" }`). Add-only, repo-relative globs, refused while the stream is leased or running, and refused (`E03`) when another stream holds the glob's scope lock. A steward must give a reason.
- Resume and allow-fixup answer 409 `scope_gap` with `files` while files the stream asked for are still outside its scope. Add them with widen scope, or pass `inScope: true` once the owner says to go on without them.
- **Rerun** a stream (`POST /v1/workstreams/:id/rerun`), as any agent already could.

Every steward action is logged on the stream's events with `steward: true`, the actor and the reason. Merging, pausing, cancelling, completing, closing or reopening an epic, auto-merge and the model matrix stay owner-only. Approving plans and changing milestones stay owner decisions too, but the owner can let a steward make them in the owner's name: turn on **Agent approvals in your name** on the Settings page (off by default; only the owner can switch it). Then a steward can approve a drafted plan (`POST /v1/epics/:id/approve` with `{ "actor": "agent:steward", "onBehalfOf": "owner", "digest": "...", "reason": "..." }`) or change milestones (`POST /v1/epics/:id/milestones` with `onBehalfOf: "owner"` and the `expectedDigest` it showed the person). Both are recorded as `owner via MCP (agent:steward)` with the reason. An agent still can't approve as itself. The actor is declared in the request body under the control-plane token, the same trust model as `owner`, so keep the token on trusted hosts.


Cloud agents can also unstick streams, as a fixer that then does the fix itself: see [CLOUD-WORKERS.md](CLOUD-WORKERS.md).

Re-run a completed reviewer: `POST /v1/workstreams/:id/rerun`.

### MCP server (optional)

`packages/mcp-server` exposes the control plane to Claude clients as MCP tools: read-only by default (overview, stuck streams, streams needing another review), plus resume, allow-fixup, rerun and widen-scope with `SEOS_MCP_ENABLE_ACTIONS=1`, and approve-plan and edit-milestones when Agent approvals is also on. Actions preview first, need a reason, and act as `SEOS_MCP_ACTOR` (default `agent:steward`), so they work only when that name is in `SEOS_V2_STEWARD_ACTORS`. Setup: [packages/mcp-server/README.md](../packages/mcp-server/README.md).

### Board swimlanes (automatic)

Every 60s (`SEOS_V2_BOARD_SYNC_MS`; off with `SEOS_V2_BOARD_SYNC=0`) the plane moves each workstream's child issue, and the epic hub issue, on the project's **Status** field:

| Status | When |
|---|---|
| Todo | planned, awaiting approval, blocked on a dependency, ready, queued, failed; or PR closed unmerged |
| In Progress | leased / running / waiting / validating |
| Review | run finished and its draft PR is open |
| Done | PR merged (also marks the workstream `merged` if the webhook missed it), cancelled, or finished with nothing to merge (reviewer/no-change) |

Only changed cards are written. Card updates require the `project` scope. The same polling interval applies to PR reconciliation when a Project is absent or board updates are disabled. Reconciliation needs GitHub access to read the repository's PRs. View status with `GET /v1/github/board` and run a pass with `POST /v1/github/board/sync`.

### Recover after a merge/retry race

A merge is terminal. The plane fences outstanding attempts and remote claims when it sees an authoritative GitHub merge. Workers check the exact workstream branch for a merged PR before running and before publishing; they do not continue on an unavailable merge lookup or missing lease confirmation. A worker-reported merged PR is independently checked against the repository, branch and workstream marker by the plane.

For pre-existing duplicate drafts, preserve unique unmerged commits and review them as separate follow-ups; never close or merge a PR solely because it shares a workstream marker. Use Command Center's board sync and doctor, compare the exact PR reference and worker state, and resolve any outstanding integration or acceptance gates before planning the next milestone. Do not edit SQLite state by hand to force advancement. Deploy both updated control plane and workers to activate the new guards.
