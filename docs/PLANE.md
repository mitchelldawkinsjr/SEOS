# Plane integration (preview)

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

## SEOS epics → Plane

`POST /v1/integrations/plane/epics/sync` with `{ "repo": "owner/name" }` writes that repo's SEOS epics to Plane,
one regular work item labelled `epic` per SEOS epic and never one per workstream. Identity is
`(external_source=seos, external_id=<epic id>)`; the managed labels are named exactly `epic` and `waiting`.

- Project: the repo's one Plane project, the same one the GitHub import uses, identified by the GitHub repo id
  (`external_source=github`). Either sync may run first and create it; each touches only items of its own source. The
  enrolled identifier applies to both. The server therefore needs `GITHUB_TOKEN` here too; if the repo cannot be read
  on GitHub, the run fails before contacting Plane.
- No Epic type: Plane's own epics (a work item type) need a paid plan, and workspace `360ws` answered that work item
  types are not in its plan (2026-12-27). The owner chose regular items labelled `epic`, so the sync never reads or
  writes a type and works on every plan. To see the epics in Plane, filter the project by the `epic` label.
- Repeated drafts: a `draft` epic with the same title as an epic in that repo that is under way or completed is left
  out, so the same epic does not show twice. The run counts it as skipped and lists it as a warning. Other drafts sync to Backlog.
  A draft that was already in Plane stays there as it is.
- Live check (`360ws`, SEOS repo, 2026-12-27): the first run created 7 items and 2 labels, left 3 repeated drafts out and
  did not touch the two items already there. A rerun has only been checked against the fake Plane.
- Objective: copied into the description only when the repo is enrolled with bodies included; otherwise the
  description is just "Synced from SEOS epic <id>". Turning bodies off later does not remove text already in Plane.
- Label names are one per project: if the repo already has a GitHub label (or a hand-made Plane label) named
  `epic` or `waiting`, both syncs use that one label.
- Waiting label: applied iff the epic's plan is `awaiting_approval` or any workstream is `waiting_human`; removed
  again on plan approval or stream resume.
- Ownership: SEOS owns the title, state, its two labels and the initial description. Plane owns priority/other labels
  and description edits after create. Editing a SEOS-owned field in Plane is repaired on the next sync and never
  copied back into SEOS.
- Reruns are idempotent (no writes when nothing changed); a run uses the same durable per-repo lock and redacted
  run ledger as the GitHub import. If one item fails, the others continue and the retry fills only what is missing.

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

## Command Center (Settings → Integrations → Plane, `/integrations/plane`)

Server env (never entered in the browser): `PLANE_API_KEY`, `PLANE_WORKSPACE_SLUG`, optional `PLANE_API_BASE_URL`
(https only), and `GITHUB_TOKEN` (read access is enough). Because the host comes only from env, the browser cannot
point the server anywhere else. `SEOS_V2_PLANE_SYNC=0` is a kill switch for the schedule.

- **Test connection** checks GitHub and Plane auth.
- **Add a repository**: discover by owner (forks/archived hidden), preview (no writes, shows counts and the private
  target), tick the export confirmation, enroll. Enrolling copies nothing; press **Sync epics** or **Import issues**.
- **Sync epics / Import issues / Pause / Pause all**: runs go to a ledger (`plane_runs`) with counts, warnings and errors.
  One running sync per repo, across manual and scheduled runs (unique index); a restart marks a stuck run `interrupted`.
- **Schedule**: two, both off by default: one for SEOS epics and one for GitHub issues. When one is on, every N minutes
  (default 15, 5–1440) each enrolled, unpaused repo is fully reconciled (it rereads everything and writes only
  differences, so no separate daily full pass is needed). Turning on epics never imports issues, which matters for a repo
  with one GitHub issue per workstream. API: `POST /v1/integrations/plane/schedule` with
  `{ "kind": "epics", "enabled": true, "intervalMin": 15 }`; without `kind` it sets the issue schedule.
- Pausing, turning the schedule off or removing env never deletes anything in Plane.

Uses the Plane v2 upsert API. If the plan does not include it, Plane answers `402` and doctor/import report it.

## Plane Cloud Free: capability findings (workspace `360ws`, 2026-12-11)

| Capability | Result |
|---|---|
| v2 auth (`X-Api-Key`), list projects / states / labels / work items / modules | works (200), offset pagination |
| `projects/upsert` (private, `network: 0`), `labels/upsert`, `work-items/upsert` | works: pilot import created 56 records, rerun 56 unchanged |
| `modules/upsert`, module work-item membership, `parent_id` via upsert | not yet exercised live (pilot repo has no milestones or sub-issues) |
| rate limit | 60 requests/min per key (docs); 429 + `Retry-After` handled |

If an endpoint is gated on a plan, Plane returns `402`; the import records it per item and continues with the rest.

## Rollout runbook

Each step that writes to live Plane, deploys, or turns on the schedule needs the owner's go-ahead.

1. **Credentials.** Create the Plane API key (Plane → Profile → API tokens). Put it in the local shell (`~/.zshrc`)
   and/or the VPS `.env` next to `docker-compose.v2.yml`, never in a GitHub issue or chat.
2. **CLI pilot (done for `dawkins-family-hub`).** `seos plane doctor` → `import --repo … ` (dry run) → check private
   target and fields → `--apply` → rerun dry run expecting 0 changes.
3. **Deploy.** Merge #46 → #47 → #48 → this PR, rebuild the control-plane image (`Dockerfile.v2`), set the `PLANE_*`
   env, restart. Migration 008 applies itself on start. Nothing syncs yet: no repos are enrolled and the schedule is off.
4. **Verify in the console.** Settings → Integrations → Plane → Test connection. Enroll `dawkins-family-hub`
   (preview first); press Import issues and expect `ok · =56`.
5. **Enroll the rest** after discovering real names (`seos plane discover --owner mitchelldawkinsjr`), e.g.
   launch-and-own, little-sprouts, dawkins-social-studio, dawkins-demo-engine: preview → confirm → enroll → Sync epics, and Import issues only where
   you want the repo's GitHub issues in Plane too.
6. **Schedule.** Turn on epics, issues or both (default every 15 min) once step 4–5 look right. Watch the run history for a day.

**Pause / rollback exercise** (do once after step 4): Pause the repo → a sync is still allowed by hand, the schedules
skip it → Resume. Then turn a schedule off → no scheduled runs appear → back on. Emergency stop without the console:
set `SEOS_V2_PLANE_SYNC=0` and restart. None of these delete anything in Plane; imported projects stay until someone
removes them in Plane by hand. To remove the feature entirely, unset `PLANE_API_KEY` (page shows "not configured").

Not in V1 (P1/P2, separate approval): GitHub Projects V2 boards and custom fields, PR/review links, webhook-triggered
sync, any write-back to GitHub, other providers.
