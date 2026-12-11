# Plane import (M0 + M1, preview)

One-way, read-only copy of a GitHub repo's issues into a [Plane](https://plane.so) project.
GitHub stays the source of truth. Nothing is written to GitHub, nothing is ever deleted in Plane.

## Setup

```sh
export PLANE_API_KEY=...            # Plane → Profile settings → API tokens. Never commit or paste it.
export PLANE_WORKSPACE_SLUG=acme    # from app.plane.so/<slug>/
# export PLANE_API_BASE_URL=https://plane.example.com   # self-hosted (https only); default https://api.plane.so
# GitHub: GITHUB_TOKEN / GH_TOKEN, or an existing `gh auth login` session (read only, never stored)
```

## Use

```sh
seos plane doctor                                   # checks GitHub + Plane auth, no writes
seos plane discover --owner mitchelldawkinsjr       # forks/archived hidden (--all to show)
seos plane import --repo owner/name                 # dry run: prints what would change
seos plane import --repo owner/name --apply         # writes
seos plane status                                   # Plane projects imported from GitHub
seos plane local init --path . --name "My Project"  # local-only repo: writes .seos/plane.json
seos plane local import --path . [--apply]          # import the manifest's tasks
```

From a SEOS checkout: `node packages/cli/bin/seos.mjs plane …`.

Exit codes: `0` ok/no changes · `1` some items failed (rerun is safe) · `2` config or auth error.

## What is copied

| GitHub | Plane | Identity (`external_source=github`, `external_id`) |
|---|---|---|
| repo | project (private, identifier from the name, e.g. `dawkins-family-hub` → `DFH`; `--identifier` to override) | repo id |
| label | label | label id |
| issue (PRs skipped) | work item: title, state, GitHub labels, link | issue id |
| milestone | module (open → planned, closed → completed, due date → target date) and its members | milestone id |
| native sub-issue | work item parent | issue ids |

- State: closed/completed → Done group, closed/not planned → Cancelled, open with `agent-working` or `pr-opened` → Started, other open → the default Todo state.
- Issue bodies are **not** exported unless `--include-bodies` (then escaped plain text).
- GitHub owns title, state and GitHub labels. Labels you add in Plane and the work-item description are kept.
- A project is matched only by external id, never by name. An identifier already taken in Plane stops the import.
- Reruns write only what changed. One import per repo at a time on a machine.

- Module membership: GitHub-imported items join/leave modules with their milestone; items you add to a module in Plane stay.
- Parents: set from GitHub sub-issues. A parent in another repo is reported, not linked. Parents set only in Plane are kept.

## Local-only repos

`.seos/plane.json` (commit it; `project_id` is generated once by `local init` and must never change):

```json
{
  "version": 1,
  "project_id": "generated-uuid",
  "name": "Local Project",
  "identifier": "LOCAL",
  "tasks": [
    { "id": "setup", "title": "Initial setup", "state": "todo" },
    { "id": "tests", "title": "Add automated tests", "state": "in_progress", "parent": "setup" }
  ]
}
```

States: `backlog`, `todo`, `in_progress`, `done`, `cancelled`. Nothing is inferred from code or commits; only the manifest is read.
A checkout with a GitHub remote is imported by its GitHub identity instead (same Plane project as `import --repo`); two different GitHub remotes are refused.

Uses the Plane v2 upsert API. If the plan does not include it, Plane answers `402` and doctor/import report it.
Not yet: Command Center UI and scheduled sync (M2).
