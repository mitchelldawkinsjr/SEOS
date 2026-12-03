# @seos/mac-worker

Reference **worker client** for SEOS. Runs on **any attached machine** (Mac preferred for heavy work). The VPS keeps orchestration; this process runs the CLIs.

## V2 remote execution (recommended)

On the control plane: `SEOS_V2_EXECUTION=remote` (VPS deploy default).

On this Mac:

```bash
export CONTROL_PLANE_URL=http://100.108.78.46:8788   # Tailscale; public :8788 also works but sends the token in cleartext
export CONTROL_PLANE_TOKEN=...   # same token as the VPS
export SEOS_WORKER_REPOS=mitchelldawkinsjr/360web-lead-engine:$HOME/Projects/360web-lead-engine
# optional: SEOS_WORKER_ID=mac-studio
bash scripts/start-mac-worker-v2.sh
```

Flow: VPS auto-tick claims a ready workstream → queues a remote launch → this worker runs OpenCode/Claude/Codex **locally** in the mapped repo → posts `runRef` back → VPS binds session/checkpoint.

Doctor check `execution_target` stays red until this worker heartbeats.

### Parallel workers

```bash
SEOS_WORKER_SLOTS=3 bash scripts/start-mac-worker-v2.sh   # ids mac-<host>-1..3
```

- Each launch runs in its own git worktree (`~/.seos/worktrees/<repo>/<branch>`, override `SEOS_WORKTREE_ROOT`), so workers never share a checkout. Retries resume the existing branch; dirty worktrees are kept, never deleted.
- The worker sends the repos it has (`SEOS_WORKER_REPOS` / `SEOS_WORKER_REPO_ROOT`) with every claim and only gets matching launches. An unmapped repo fails with `repo_not_available`; the worker never falls back to its own cwd.
- After the run the worker commits leftovers, pushes the branch and opens the draft PR, but only if the plane confirms it still holds the launch (`launchHeld`); a reclaimed run publishes nothing.
- Claims are idempotent per worker id, and HTTP calls time out after `SEOS_WORKER_HTTP_TIMEOUT_MS` (default 15000).
- The plane's concurrency cap (`maxConcurrentWorkstreams`, default 3) and scope locks still limit how much runs at once.
- Branches are `seos/<key>-<last 8 of workstream id>` unless the workstream already has a bound branch (from its draft PR), so the same key in two epics never collides.
- Heartbeats carry the current `launchId`: the plane renews the lease, and reclaims the launch if those heartbeats stop for 90s even while the worker itself is alive.
- SIGTERM/Ctrl-C kills the agent and releases the claim (`worker_shutdown`) so the plane reschedules immediately. A second signal force-exits.

### Run under launchd (restart on crash and at login)

```bash
export CONTROL_PLANE_URL=http://100.108.78.46:8788   # Tailscale address: token never crosses the internet in cleartext
export CONTROL_PLANE_TOKEN=...
export SEOS_WORKER_REPOS=owner/repo:/abs/path
SEOS_WORKER_SLOTS=2 bash scripts/install-mac-worker-launchd.sh
# logs: ~/.seos/logs/worker-<n>.log   settings: ~/.seos/worker.env (mode 600)
bash scripts/install-mac-worker-launchd.sh --uninstall
```

## It handoff (optional)

On claim/complete the worker writes `~/.seos/it-handoff.json` via `@seos/it-bridge` (never blocks the launch). Publish a review board with:

```bash
npm run it:publish -- publish launch <launchId> --worker "$SEOS_WORKER_ID"
```

See [`packages/it-bridge/README.md`](../it-bridge/README.md) and [itcan.do](https://itcan.do).

## Legacy issue jobs

Still supported (`/v1/workers/heartbeat` + claim). Harness modes:

| `SEOS_WORKER_HARNESS` | Behavior |
|----------------------|----------|
| `dry` (default) | No edits; returns `no_changes` + `fallbackRecommended` |
| `shell` | Runs `SEOS_WORKER_COMMAND` with `{issue}`, `{repo}`, `{branch}`, `{model}`, `{workdir}` |

## Concurrency

One heavy local AI task at a time (`busy` heartbeat).

## See also

[Local-First Runtime](../../docs/02-architecture/LOCAL_FIRST_RUNTIME.md)
