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
| `seos_find_stuck` | Parked (`waiting_human`, with the park reason), failed, `recovery_required`, `waiting_quota`, and frozen streams (active but silent for `staleMinutes`, default 120). Each has a suggested next step. |
| `seos_find_needs_review` | Implementers whose last review asked for changes, that finished a fixup since, with no newer review and no reviewer queued or running. Suggests the reviewer to re-run. |

Actions (only with `SEOS_MCP_ENABLE_ACTIONS=1`):

| Tool | Control-plane route |
|---|---|
| `seos_resume` | `POST /v1/workstreams/:id/resume` |
| `seos_allow_fixup` | `POST /v1/workstreams/:id/allow-fixup` |
| `seos_rerun` | `POST /v1/workstreams/:id/rerun` |
| `seos_widen_scope` | `POST /v1/workstreams/:id/scope` (add-only globs) |

Every action:

- needs a `reason`, which lands in the stream's events;
- runs in two calls: the first returns a preview and a `confirmToken`, the second (same arguments plus `confirm`) does it. The token is a digest of the stream's id, state, version and the arguments, so it fails if anything changed in between. The client is told to show the preview and confirm only after the person says yes;
- acts as `SEOS_MCP_ACTOR` (default `agent:steward`), which must be an `agent:` name. The control plane allows it only if that name is in `SEOS_V2_STEWARD_ACTORS` (see [docs/SETUP-V2.md](../../docs/SETUP-V2.md#steward-agent-optional)), so the steward rules (no resuming owner pauses, fixup cap, scope locks) still apply.

Merging, approving plans, pausing, cancelling, routing and deploys are not exposed.

## Settings

All from the environment. Tokens never go through tool input.

| Variable | Default | |
|---|---|---|
| `SEOS_CONTROL_PLANE_URL` | (required) | e.g. `http://127.0.0.1:8787` on the VPS, or its Tailscale address |
| `SEOS_CONTROL_PLANE_TOKEN` | | the control plane's `CONTROL_PLANE_TOKEN` |
| `SEOS_MCP_ENABLE_ACTIONS` | off | `1` adds the action tools |
| `SEOS_MCP_ACTOR` | `agent:steward` | must match a name in `SEOS_V2_STEWARD_ACTORS` |
| `SEOS_MCP_HTTP_TOKEN` | | required for `--http`; a separate token for MCP clients |
| `SEOS_MCP_HTTP_HOST` / `SEOS_MCP_HTTP_PORT` | `127.0.0.1` / `8788` | `--http` listen address |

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

## Tests

```bash
node --test packages/mcp-server/test/*.test.mjs
```

The tests run against a fake control plane (`test/fake-control-plane.mjs`) that mirrors the `/v1` routes and the steward rule.
