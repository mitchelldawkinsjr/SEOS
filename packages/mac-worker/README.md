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

- Each launch runs in its own git worktree (`~/.seos/worktrees/<repo>/<branch>`, override `SEOS_WORKTREE_ROOT`), so workers never share a checkout. Retries resume the existing branch; dirty worktrees are kept, never deleted. A retry is told which files an earlier run left on the branch. Tracked work and the index are checkpointed privately under `refs/worktree/seos-recovery` before merging a newer base or remote branch, then restored with the index; the checkpoint never joins the PR branch history. Untracked and ignored files are left in place. An incomplete merge, collision, or failed restoration stops rather than publishing uncertain work. If the private recovery ref remains, inspect the local worktree, finish or resolve the merge, recover the checkpoint and remove the ref only after verifying the saved work is present. Never discard a recovery ref merely to clear the gate.
- The worker sends the repos it has (`SEOS_WORKER_REPOS` / `SEOS_WORKER_REPO_ROOT`) with every claim and only gets matching launches. An unmapped repo fails with `repo_not_available`; the worker never falls back to its own cwd.
- After the run the worker commits leftovers, pushes the branch and opens the draft PR, but only if the plane confirms it still holds the launch (`launchHeld`); a reclaimed run publishes nothing.
- Claims are idempotent per worker id, and HTTP calls time out after `SEOS_WORKER_HTTP_TIMEOUT_MS` (default 15000).
- The plane's concurrency cap (`maxConcurrentWorkstreams`, default 3) and scope locks still limit how much runs at once.
- Branches are `seos/<key>-<last 8 of workstream id>` unless the workstream already has a bound branch (from its draft PR), so the same key in two epics never collides.
- Heartbeats carry the current `launchId`: the plane renews the lease, and reclaims the launch if those heartbeats stop for 90s even while the worker itself is alive.
- One agent run may take 40 minutes (`SEOS_WORKER_TIMEOUT_MS`, default 2400000). At the limit the worker stops it, the launch ends as `timeout`, and its files stay on the branch for the next launch. The plane lets one claim run for 2 hours (`SEOS_V2_REMOTE_CLAIM_HARD_MAX_S`, default 7200), which covers a full run, the repo checks and a fix run; raise both together, the plane first.
- SIGTERM/Ctrl-C kills the agent and releases the claim (`worker_shutdown`) so the plane reschedules immediately. A second signal force-exits.

### What the console shows while an agent works

After each finished tool call the worker compares the worktree with git (`src/changes.mjs`) and sends two diffs: the edit that just happened, in the transcript, and everything on the branch so far compared with its base, for the **Changes** tab. It uses an index and object folder of its own in the temp folder, so the agent's staging area and the repository are not touched.

- Files that git ignores are never sent. Files that can hold secrets (`.env*`, `*.pem`, `credentials.json` and the like) are listed without their contents, and known token formats are blanked in the rest. Text that an agent prints itself is sent as before.
- An edit is cut at 400 lines per file and 16,000 characters, the branch diff at 1,500 lines per file and 400,000 characters. Each cut says how much is missing.
- Edits that finish within the same moment share one block.
- `SEOS_WORKER_DIFFS=0` turns both off.

### Run under launchd (restart on crash and at login)

```bash
export CONTROL_PLANE_URL=http://100.108.78.46:8788   # Tailscale address: token never crosses the internet in cleartext
export CONTROL_PLANE_TOKEN=...
export SEOS_WORKER_REPOS=owner/repo:/abs/path
SEOS_WORKER_SLOTS=2 bash scripts/install-mac-worker-launchd.sh
# logs: ~/.seos/logs/worker-<n>.log   settings: ~/.seos/worker.env (mode 600)
bash scripts/install-mac-worker-launchd.sh --uninstall
```

## Legacy issue jobs

Still supported (`/v1/workers/heartbeat` + claim). Harness modes:

| `SEOS_WORKER_HARNESS` | Behavior |
|----------------------|----------|
| `dry` (default) | No edits; returns `no_changes` + `fallbackRecommended` |
| `shell` | Runs `SEOS_WORKER_COMMAND` with `{issue}`, `{repo}`, `{branch}`, `{model}`, `{workdir}` |

## Concurrency

One heavy local AI task at a time (`busy` heartbeat).

## See also

- [Local-First Runtime](../../docs/02-architecture/LOCAL_FIRST_RUNTIME.md)
- [M1 pause wiring](../control-plane/src/ws1-pause/WIRING.md)
- [M1 wiring map](../../docs/M1-WIRING.md)
