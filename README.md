# SEOS — a Software Engineering Operating System

**SEOS is a reusable layer that coordinates specialized AI engineering agents from idea to production, while humans stay accountable for judgment and ownership.** (Formerly `issue-bench`.)

Drop it into a repo, run the install, and opening an issue starts the pipeline: auto-spec → auto-implement → draft PR → **you merge**.

> **New here?** Walk the interactive explainer: **[How SEOS works](https://mitchelldawkinsjr.github.io/SEOS/)** — then read the narrative **[Building a Team of Engineers](https://www.mitchelldawkins.com/blog/team-of-engineers-cursor-agent-pipeline)** and **[docs/](docs/)** for the operating model.

## Versions

| Line | What it is | Where |
|---|---|---|
| **V1** | GitHub Actions + Cursor pipeline installed by `npx @mitchdawkinsjr/seos init` (issue → spec → implement → draft PR) | [`v1` branch](https://github.com/mitchelldawkinsjr/SEOS/tree/v1), tags `v1.*` |
| **V2** | Self-hosted control plane, Mac workers and Command Center console (epics, parallel workstreams, reviewer agents) | `main`, tags `v2.*` |

V2 is additive: the V1 CLI, templates and workflows still ship from this repo and keep working. V1-only fixes go to the `v1` branch; issues and PRs are labelled `v1` or `v2`.

## The operating model (read this before installing)

### Engineering is bigger than coding
Shipping software is a chain of decisions across many disciplines — planning, architecture, implementation, testing, documentation, review, security, accessibility, deployment, and learning. AI tools are great at *coding*. SEOS coordinates the *rest of engineering* around it. → [Why SEOS Exists](docs/00-vision/WHY_SEOS_EXISTS.md)

### Specialist agents, not one mega-agent
Each discipline is an independent, bounded [agent role](docs/03-agents/README.md) with a documented contract. Planning and Coding ship today; more roles are on the [Roadmap](docs/00-vision/ROADMAP.md).

### A lifecycle, not a pile of Actions
```
Intent → Planning → (Architecture) → Implementation → Validation
→ Documentation → Review → Deployment → Health → Learning → Knowledge
```
The [lifecycle](docs/01-concepts/ENGINEERING_LIFECYCLE.md) is the abstraction; GitHub labels and workflows are one implementation of the [state machine](docs/01-concepts/STATE_MACHINE.md).

### Repository intelligence over generic prompting
Agents read composed context from `.github/AGENT.md` + `agent-rules/` + `agent-overrides/` (the [Context Engine](docs/02-architecture/CONTEXT_ENGINE.md)). Behavior gaps become rule updates, then `npm run agent:compose`.

### Humans stay in control
[Human gates](docs/01-concepts/HUMAN_GATES.md): you open the issue and you merge the PR. Opt out with `no-agent` / `agent-manual`, or turn off auto stages with repo variables.

## What runs today

```text
Open issue → needs-spec → OpenAI spec → ready → Cursor cloud agent → draft PR → you merge
```

| Stage | Trigger | Who | Gate |
|-------|---------|-----|------|
| Planning | Auto on open (`needs-spec`) | Planning Agent (OpenAI) | Opt out: `no-agent` |
| Implementation | Auto after spec (`ready`) | Coding Agent (Cursor cloud) | Opt out: `agent-manual` |
| Merge | PR open | You | Always human |

Jobs are **chained in one workflow** (bot-added labels do not trigger other workflows). Manual `ready` still works via `issue-implement.yml`.

Tier 2 (CI gates, Bugbot/Ponytail/Intent review, deploy health) is documented in [docs/recipes/](docs/recipes/) and proven on [Fasted](docs/06-case-studies/FASTED.md).

## Install SEOS V2

V2 runs as three parts: a **control plane** (API + scheduler + SQLite) on a server, one or more **workers** on machines that have the agent CLIs and repo checkouts, and the **Command Center** console. Specs: [`docs/specs/seos-v2/`](docs/specs/seos-v2/).

**Prerequisites:** Node 20+, Docker (for the server), and on each worker the agent CLIs you route to (OpenCode, Claude Code, Codex) signed in, plus `gh` authenticated.

### 1. Try it locally (no provider spend)

```bash
npm install
npm run start:v2                                   # control plane on http://127.0.0.1:8787 (token: dev)
cd packages/console && npm run dev -- --port 5174  # Command Center on http://127.0.0.1:5174
npm run verify:v2                                  # mock-path checks
```

### 2. Run the control plane on a server

```bash
export CONTROL_PLANE_TOKEN=$(openssl rand -hex 32)
export CONSOLE_API_URL=http://<plane-host>:8788          # where the console calls the API
docker compose -f docker-compose.v2.yml up -d --build   # API :8788, console :8042
curl -H "Authorization: Bearer $CONTROL_PLANE_TOKEN" http://127.0.0.1:8788/v1/doctor
```

Or deploy from your machine over SSH: `SEOS_SSH_HOST=user@host SEOS_V2_PUBLIC_URL=http://host:8788 npm run deploy:v2`. Keep workers on a private network (e.g. Tailscale) so the token never travels in cleartext. Details and flags: [`docs/DEPLOY-V2.md`](docs/DEPLOY-V2.md).

### 3. Attach workers

On each Mac (or any machine with the CLIs):

```bash
export CONTROL_PLANE_URL=http://<plane-host>:8788
export CONTROL_PLANE_TOKEN=...                       # same token as the plane
export SEOS_WORKER_REPOS=owner/repo:$HOME/Projects/repo
SEOS_WORKER_SLOTS=3 bash scripts/install-mac-worker-launchd.sh   # 3 parallel workers, restart on crash/login
```

Settings are saved to `~/.seos/worker.env`. Use `bash scripts/start-mac-worker-v2.sh` to run one in the foreground instead. Each launch gets its own git worktree. See [`packages/mac-worker/README.md`](packages/mac-worker/README.md).

### 4. Connect a repo and start an epic

```bash
npm run repo:wire:v2 -- owner/repo              # labels, ingest workflow, secrets, webhook
npm run repo:wire:v2 -- owner/repo --issue 1    # label an issue → draft epic
```

Approve the plan in the Command Center; the plane then schedules workstreams in parallel across your workers, reviewer agents check each PR, and you merge. More: [`docs/SETUP-V2.md`](docs/SETUP-V2.md).

## Install SEOS V1

### Option A — CLI (fastest)

```bash
npx @mitchdawkinsjr/seos init --preset vite-react --yes --name "My App" --repo owner/repo
npm install
```

The `@mitchdawkinsjr/seos` CLI is a self-contained npm package: it bundles the workflows, Context Engine sources, and dispatch scripts, so `npx @mitchdawkinsjr/seos init` works in any repo with no clone of SEOS required. (The bin name is `seos`, so once installed the command is just `seos init`.)

Add `OPENAI_API_KEY` and `CURSOR_API_KEY` to GitHub Actions secrets. See [docs/SETUP.md](docs/SETUP.md).

> Maintainers: to publish a new version, run `npm run bundle` (or rely on the automatic `prepublishOnly` hook) from `packages/cli/`, then `npm publish --access=public`. The package is scoped (`@mitchdawkinsjr/seos`) with `publishConfig.access: public`. The bundle (`packages/cli/assets/`) is gitignored and regenerated from `workflows/` + `context/` + `packages/dispatch/` to avoid drift.

### Option B — Copy the template

Copy [`template/`](template/) into your repo (workflows, Context Engine sources, scripts, `package.json`). Details in [template/README.md](template/README.md). Enable **Use this template**: [docs/TEMPLATE_REPOSITORY.md](docs/TEMPLATE_REPOSITORY.md).

## Adopt SEOS in a new repository

A repository should be installable with **product-specific configuration, not runtime changes**. You provide:

- **Context** — edit `.github/AGENT.md` and `agent-rules/`, then `npm run agent:compose`.
- **Configuration** — tune `.github/seos.yml` and optional `AGENT_AUTO_*` repo variables.
- **Knowledge** — capture lessons under `.github/agent-knowledge/` and promote into the guide.

The framework supplies the engineering workflow. See [docs/SETUP.md](docs/SETUP.md) and the [Design Principles](docs/00-vision/DESIGN_PRINCIPLES.md).

## How Fasted demonstrates the architecture

[Fasted](https://github.com/mitchelldawkinsjr/Fasted) is the first production consumer and the proving ground. Generic capabilities proven there migrate into SEOS; domain-specific behavior stays in Fasted; the framework never depends on Fasted. → [Fasted case study](docs/06-case-studies/FASTED.md)

## Repo layout

| Path | Purpose |
|------|---------|
| [`site/`](site/) | Public interactive explainer ([GitHub Pages](https://mitchelldawkinsjr.github.io/SEOS/)) |
| [`docs/`](docs/) | SEOS operating model, architecture, agent roles, guides, reference |
| [`template/`](template/) | Consumer-facing template (copy into your app) |
| [`packages/dispatch`](packages/dispatch/) | `@seos/dispatch` — compose, load-config, implement router, Cursor dispatch |
| [`packages/control-plane`](packages/control-plane/) | Optional local-first dispatcher (any host; queue, worker health, Cursor fallback) |
| [`packages/mac-worker`](packages/mac-worker/) | Reference worker client for any attached machine (heartbeat → claim → harness → result) |
| [`packages/cli`](packages/cli/) | `npx @mitchdawkinsjr/seos init` |
| [`packages/console`](packages/console/README.md) | Command Center console (M1 screenshots, Runtime/epic workspace review) |
| [`workflows/`](workflows/) | Canonical workflow YAML (auto-triage, spec, implement) |
| [`context/`](context/) | Context Engine sources (guide, rules, overrides, manifest, presets) |

## Development

```bash
npm install
npm run sync-template    # copy workflows + context + scripts into template/
npm run validate
npm test
```

M1 wiring map (screenshots, Runtime/epic-workspace review, Epics rename and rows, waiting feed, scope-gap card, Pause / Restore): [docs/M1-WIRING.md](docs/M1-WIRING.md).

## Learn more

- **[Interactive explainer](https://mitchelldawkinsjr.github.io/SEOS/)** — how SEOS works in the browser
- [Documentation home](docs/README.md) — start with the operating model
- [Blog: Building a Team of Engineers](https://www.mitchelldawkins.com/blog/team-of-engineers-cursor-agent-pipeline)
- [Setup guide](docs/SETUP.md) · [Labels](docs/LABELS.md) · [Roadmap](docs/00-vision/ROADMAP.md)

## License

MIT
