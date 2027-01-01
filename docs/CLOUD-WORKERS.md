# Cloud workers

Cloud agents (Claude Code on the web, Cursor cloud agents, and any agent that can call the SEOS MCP server) can hold a SEOS launch the way a Mac worker does. They reach the plane through the MCP server, never the plane's private address.

## What a cloud worker takes

A cloud worker is a fixer first. Each claim goes in this order:

1. **A queued fix round.** Streams that came back from review (`changes_requested`) go first, the one with the most rejected reviews ahead of the rest, then streams whose earlier launches failed.
2. **A parked stream it can unstick**, when rescues are on (below) and a scheduler slot is free. Streams with the most rejected review rounds go first. The fix launch the scheduler then queues is held for that cloud worker for `SEOS_V2_CLOUD_RESCUE_HOLD_S` (default 600 seconds). Until it claims that launch, the worker takes nothing else: claiming again answers `rescued` with `pending: true` and `retryAfterSeconds`, even if other fix or new work is already queued. A rescue that is still waiting for its launch counts as a busy slot for every cloud worker.
3. **One SEOS improvement task**, when improvements are on (below) and the worker can push to the SEOS repository.
4. **New work**, only when there is nothing to fix.

Cloud workers never take reviewer launches, so a second, attached worker still reviews every change. They respect the same stream cap: the scheduler queues launches, cloud workers only claim them.

## Rescues (off by default)

A rescue uses the steward powers already described in [SETUP-V2.md](SETUP-V2.md#steward-agent-optional), under one steward name:

```bash
SEOS_V2_STEWARD_ACTORS=agent:steward,agent:cloud
SEOS_V2_CLOUD_STEWARD_ACTOR=agent:cloud   # empty turns rescues off
SEOS_V2_CLOUD_MAX_RESCUES=2               # per stream, between owner decisions
```

- A stream parked at the review repair limit gets one fix round (`allow-fixup`), within `SEOS_V2_STEWARD_MAX_FIXUPS`.
- A stream parked for a mechanical reason (`launch_failures`, `stale_worker`, `launch_not_claimed`, `claude_login`, `verification_env`) is resumed. A steward resume does not reset the failure streak, so one more failure parks it again.
- Owner pauses, exhausted escalations and scope requests stay with the owner.
- Each park is rescued once. Every rescue is a `cloud_rescue` event on the stream.

These lines go in the VPS `.env` in the deploy directory. `docker-compose.v2.yml` passes them to the control plane, and `scripts/deploy-v2-control-plane.sh` keeps them across redeploys. The same goes for the `SEOS_V2_CLOUD_*` timings below.

## Improving SEOS itself (off by default)

When no stream needs fixing, a cloud worker can take one task that improves SEOS:

```bash
SEOS_V2_CLOUD_IMPROVEMENTS_REPO=mitchelldawkinsjr/SEOS  # empty turns them off
SEOS_V2_CLOUD_IMPROVEMENT_EVERY_H=24                     # at most one task per window
```

- The brief carries what SEOS has learned: the Learning proposals still waiting on the owner, first-pass acceptance overall and by starting model, attempts per stream, check compliance, the post-merge fix rate and the most common reasons for repeat work.
- The agent makes one small change with tests on a `seos-improve/…` branch and hands back the branch. SEOS opens a draft PR (with a `seos:improvement:<id>` line) and adds a Learning item that links it. Nothing merges or deploys by itself.
- One task at a time across all cloud workers. It uses the same heartbeat and complete tools with its `imp_…` id, and goes back to the pool if the worker goes silent past `SEOS_V2_CLOUD_SILENCE_S`. A task handed back with `ok: false` also ends the window.
- It is not a work stream, so it does not take one of the scheduler's stream slots.

## Telling agents apart

Agent names are `claude-code`, `codex` (a Codex cloud task), `chatgpt` (ChatGPT's agent), `cursor` and `other`; the worker id and the recorded model carry the name, so model performance can compare them. Through the public MCP server, a session that signed in through chatgpt.com may only claim as `codex` or `chatgpt`, one that signed in through claude.ai only as `claude-code`, and one that signed in through cursor.com (Cursor's cloud agents and automations) only as `cursor`. For Cursor, the MCP server's `SEOS_MCP_OAUTH_REDIRECT_HOSTS` must include `cursor.com`; its callback is `https://www.cursor.com/agents/mcp/oauth/callback`. Every steering action's reason ends with `[via <host>]` for the app that signed in, though all of them act under the one steward name. Sessions using the static token (Cursor, scripts) are not checked.

## Suggestions back to SEOS

When a stream failed or went round in review because of SEOS itself, the agent can add one `improvement` when it completes: a prose rule for implementers or reviewers, a note for the owner, or a repository check (`ban`, `boundary`, `deprecated`, `verify_command`, `type`, `test`). It lands in Learning as a proposal (`source: cloud-worker`). Nothing reaches prompts or the repository until the owner approves it, exactly as for the learning analyst's proposals.

## Leases

Cloud agents report between tool calls, so they get longer limits than Mac workers:

```bash
SEOS_V2_CLOUD_SILENCE_S=1200   # reclaim after this long without a heartbeat
SEOS_V2_CLOUD_HARD_MAX_S=7200  # longest one claim may run
```

## In the Command Center

The worker strip, the Status roster and the Runtime page show each cloud agent by name with the stream (or SEOS improvement task) it holds:

| Status | Meaning |
| --- | --- |
| working | It holds work and was heard from within `SEOS_V2_CLOUD_SILENCE_S`. |
| no word | It holds work but has been silent longer than that; SEOS takes the launch back. |
| waiting | It holds nothing and claimed in the last 90 seconds. |
| ended | It holds nothing and stopped claiming. It leaves the strip and stays in the Status roster for 6 hours. |

When none is working, the strip and the roster say so and when one was last here.

## API (plane)

| Route | Body | Answer |
| --- | --- | --- |
| `POST /v1/workers/v2/cloud/claim` | `agent` (`claude-code`, `codex`, `chatgpt`, `cursor`, `other`), `session`, `repos`, optional `branchPrefix` (`claude/`), `model`; the MCP server adds `via` | `launch` (with `prRef` and, for a fix round, `reviewFindings`), `brief`, `heartbeatEverySeconds`; or `launch: null` with `rescued` (`pending: true` while its launch is not queued yet) or `retryAfterSeconds` |
| `POST /v1/workers/v2/cloud/heartbeat` | `workerId`, `launchId`, optional `note` | `held` (false: stop, push nothing) |
| `POST /v1/workers/v2/cloud/launches/:id/complete` | `workerId` and one of: `branch` (the plane opens the draft PR), `prRef` (must carry `seos:workstream:<id>`), `scopeGap`, or `ok: false` with `code` and `message`; optional `summary`, `model`, `improvement` | the launch result |

Cloud ids (`cloud-<agent>-<session>`) are refused on the plain `/v1/workers/v2/claim` route.
