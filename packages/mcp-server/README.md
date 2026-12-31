# @seos/mcp-server

An [MCP](https://modelcontextprotocol.io) server that wraps the SEOS v2 control plane, so a Claude client (Claude Code, Claude Desktop, or a remote connector) can read work streams and, when you allow it, unstick them as the steward.

No dependencies; Node 20+.

## Tools

Read-only (always on):

| Tool | What it does |
|---|---|
| `seos_overview` | Epics, streams by state, what is stuck or needs another review, live workers. Start here. |
| `seos_list_workstreams` | Streams filtered by epic, state or role. |
| `seos_get_workstream` | One stream (id or key) with its recent events. |
| `seos_find_stuck` | Parked (`waiting_human`, with the park reason), failed, `recovery_required`, `waiting_quota`, and frozen streams (active but silent for `staleMinutes`, default 120). Each has a suggested next step. A stream that needs a scope change carries `needsScope.files`: the files waiting for the owner's OK, with `namedEarlier` for the ones an earlier park named. |
| `seos_find_needs_review` | Implementers whose last review asked for changes, that finished a fixup since, with no newer review and no reviewer queued or running. Suggests the reviewer to re-run. |
| `seos_list_cloud_improvements` | Read-only directed queue, scope, priority, dependencies and verified PR status. |
| `seos_get_milestones` | An epic's milestones with status and checklist, the milestone picked to plan next, the drafted plan waiting for approval, and whether Agent approvals is on. |

Actions (only with `SEOS_MCP_ENABLE_ACTIONS=1`):

| Tool | Control-plane route |
|---|---|
| `seos_resume` | `POST /v1/workstreams/:id/resume` |
| `seos_allow_fixup` | `POST /v1/workstreams/:id/allow-fixup` |
| `seos_rerun` | `POST /v1/workstreams/:id/rerun` |
| `seos_widen_scope` | `POST /v1/workstreams/:id/scope` (add-only globs) |
| `seos_approve_plan` | `POST /v1/epics/:id/approve`, in the owner's name (see below) |
| `seos_edit_milestones` | `POST /v1/epics/:id/milestones`, in the owner's name (see below) |
| `seos_directed_cloud_improvement` | `POST /v1/cloud-improvements/preview` then `/confirm` in the owner's name; see [directed queue contract](../../docs/specs/seos-v2/DIRECTED-CLOUD-IMPROVEMENTS.md). |

Every action:

- needs a `reason`, which lands in the stream's events;
- except for directed queue server tokens (see contract), runs in two calls: the first returns a preview and a `confirmToken`, the second (same arguments plus `confirm`) does it. The token is a digest of the stream's id, state, version and the arguments, so it fails if anything changed in between. The client is told to show the preview and confirm only after the person says yes;
- `seos_resume` and `seos_allow_fixup` give no `confirmToken` while files the stream asked for are still outside its scope: they return `filesOutsideScope` instead. Widen the scope first, or preview again with `inScope: true` once the owner says to go on without them;
- acts as `SEOS_MCP_ACTOR` (default `agent:steward`), which must be an `agent:` name. The control plane allows it only if that name is in `SEOS_V2_STEWARD_ACTORS` (see [docs/SETUP-V2.md](../../docs/SETUP-V2.md#steward-agent-optional)), so the steward rules (no resuming owner pauses, fixup cap, scope locks) still apply.

### Approving plans and changing milestones in the owner's name

`seos_approve_plan` and `seos_edit_milestones` are owner decisions. The agent can make them only for the owner, after the person says yes to the preview, and only when all of these hold:

- the owner has turned on **Agent approvals in your name** on the Command Center's Settings page (off by default, and only the owner can switch it);
- `SEOS_MCP_ACTOR` is listed in `SEOS_V2_STEWARD_ACTORS`;
- the confirm call carries the digest it previewed (the drafted plan's digest, or the milestones' digest), so a plan or milestone list that changed in between is refused with `E_STALE`.

The control plane records the approval or edit as `owner via MCP (agent:steward)`, with the reason, so the timeline shows who acted and why. An agent still can't approve as itself.

`seos_edit_milestones` takes ops applied in order: `add` (title, bullets, `after`), `rename`, `setBullets` and `move` (`before` or `after`), plus `next` to pick the milestone the next plan is built from (`null` clears the pick). The change is written to the epic's GitHub issue, where milestones live. Milestones that have started keep their checklist and place; renaming them is allowed. The next pick must come after every unfinished milestone, so move it ahead first.

Merging, pausing, cancelling, routing and deploys are not exposed.

### Cloud worker tools

With `SEOS_MCP_ENABLE_WORKER=1`, a cloud agent (Claude Code on the web, a Cursor cloud agent, or any agent that can call this server) can take a SEOS launch the way a Mac worker does:

| Tool | Control-plane route |
|---|---|
| `seos_worker_claim` | `POST /v1/workers/v2/cloud/claim` |
| `seos_worker_heartbeat` | `POST /v1/workers/v2/cloud/heartbeat` |
| `seos_worker_complete` | `POST /v1/workers/v2/cloud/launches/:id/complete` |

The plane decides what the agent gets. Fix rounds after rejected reviews come first, then streams whose runs failed, then parked streams it may unstick, and new work only when nothing needs fixing. It checks the holder, the branch and the PR marker before it binds anything. The claim returns a brief the agent follows step by step. These tools have no preview step, because they are the worker protocol, not owner decisions; reviews, merges and owner actions are not among them. See [docs/CLOUD-WORKERS.md](../../docs/CLOUD-WORKERS.md).

To set up a cloud agent:

- **Claude Code on the web**: add this server as a custom connector (OAuth, below). Ask the session to "take a SEOS work stream for owner/repo with branchPrefix claude/", unless the environment allows pushes to any branch.
- **Cursor cloud agents**: add the `https://<host>/mcp` URL as a remote MCP server with an `Authorization: Bearer` header.
- **Codex cloud**: secrets are removed before the agent runs and MCP support there is not documented, so this route may not fit it.

### Posting to Slack as Wody

With `SEOS_MCP_SLACK_TOKEN` and `SEOS_MCP_SLACK_CHANNELS` set, a Claude sign-in gets `seos_slack_post`: a message, or a reply in a thread, posted by the owner's own Slack app (named Wody, Claude's name to the owner) instead of the owner's account. ChatGPT's sign-in, the fixed bearer token and stdio don't see the tool and are refused if they call it. It posts at once, only in the listed channels, with person mentions but no channel-wide pings. SEOS reads nothing from Slack, so no post approves anything. Setup: [docs/WODY-SLACK.md](../../docs/WODY-SLACK.md).

## Settings

All from the environment. Tokens never go through tool input.

| Variable | Default | |
|---|---|---|
| `SEOS_CONTROL_PLANE_URL` | (required) | e.g. `http://127.0.0.1:8787` on the VPS, or its Tailscale address |
| `SEOS_CONTROL_PLANE_TOKEN` | | the control plane's `CONTROL_PLANE_TOKEN` |
| `SEOS_MCP_ENABLE_ACTIONS` | off | `1` adds the action tools |
| `SEOS_MCP_ENABLE_WORKER` | off | `1` adds the cloud worker tools |
| `SEOS_MCP_ACTOR` | `agent:steward` | must match a name in `SEOS_V2_STEWARD_ACTORS` |
| `SEOS_MCP_SLACK_TOKEN` | | bot token (`xoxb-`) of the Slack app Claude posts as; unset = no Slack tool |
| `SEOS_MCP_SLACK_CHANNELS` | | comma-separated channel ids it may post in; the first is the default |
| `SEOS_MCP_HTTP_TOKEN` | | required for `--http`; a separate token for MCP clients |
| `SEOS_MCP_HTTP_HOST` / `SEOS_MCP_HTTP_PORT` | `127.0.0.1` / `8788` | `--http` listen address |
| `SEOS_MCP_OAUTH` | off | `1` turns on OAuth sign-in for `--http` (see below) |
| `SEOS_MCP_PUBLIC_URL` | | required with OAuth: the public `https://host` clients reach |
| `SEOS_MCP_OAUTH_STORE` | (memory only) | JSON file for registered clients and token hashes, written mode 600 |
| `SEOS_MCP_OAUTH_REDIRECT_HOSTS` | `claude.ai,claude.com` | hosts allowed as OAuth redirect targets (https only) |

## Add it to a client

Claude Code (stdio), with the variables above exported in the shell that starts Claude Code (for example from your password manager):

```bash
claude mcp add seos -- node /path/to/SEOS/packages/mcp-server/bin/seos-mcp.mjs
```

Remote (Streamable HTTP, JSON responses, `POST /mcp`):

```bash
SEOS_MCP_HTTP_TOKEN=... node packages/mcp-server/bin/seos-mcp.mjs --http
claude mcp add --transport http seos https://<host>/mcp --header "Authorization: Bearer $SEOS_MCP_HTTP_TOKEN"
```

Put it behind HTTPS (for example the same reverse proxy as the control plane) before exposing it beyond localhost or Tailscale. `GET /healthz` answers without a token.

### OAuth sign-in (Claude custom connectors)

Claude's custom connectors sign in with OAuth rather than a fixed header. With `SEOS_MCP_OAUTH=1` and `SEOS_MCP_PUBLIC_URL=https://<host>`, the HTTP server also serves:

- `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`; a 401 from `/mcp` points at the first;
- `/register`: dynamic client registration, public clients only, redirect URIs limited to https on `SEOS_MCP_OAUTH_REDIRECT_HOSTS`;
- `/authorize`: a sign-in page that asks for `SEOS_MCP_HTTP_TOKEN` (5 wrong tries lock it for 15 minutes), PKCE `S256` only, codes valid for 60 seconds and usable once;
- `/token`: access tokens for 1 hour, refresh tokens for 30 days, rotated on use.

Only SHA-256 hashes of tokens are kept, in `SEOS_MCP_OAUTH_STORE` if set. The static bearer token keeps working for Claude Code and Codex. In Claude, add the connector with the `https://<host>/mcp` URL, **Sign in now** and **Register automatically**. To sign every client out, delete the store file and restart.

## Tests

```bash
node --test packages/mcp-server/test/*.test.mjs
```

The tests run against a fake control plane (`test/fake-control-plane.mjs`) that mirrors the `/v1` routes, the steward rule and the Agent approvals switch.
