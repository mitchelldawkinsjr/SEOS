# seos-v2-sandbox wiring

Private sandbox for managed V2 epics. Runtime is **OpenCode** (`SEOS_V2_MODE=opencode`). Bedrock/Ergo stay OFF until AWS access + owner enable.

## Required repo secrets

| Secret | Purpose |
|---|---|
| `CONTROL_PLANE_URL` | Reachable V2 control plane base URL (no trailing slash), e.g. `https://seos.example` or Tailscale URL |
| `CONTROL_PLANE_TOKEN` | Bearer token matching the control plane |

`127.0.0.1` only works from self-hosted runners on the same host — GitHub-hosted runners cannot reach your laptop loopback.

## Required variables

| Variable | Value |
|---|---|
| `SEOS_V2_ENABLED` | `1` |
| `SEOS_V2_MODE` | `opencode` |
| `SEOS_PARENT_REPO` | `mitchelldawkinsjr/SEOS` |

## Labels

`seos:managed`, `seos:blocked`, `seos:review`, `seos:paused`, plus standard pipeline labels.

## Portfolio Project

Optional projection: [SEOS V2 #3](https://github.com/users/mitchelldawkinsjr/projects/3) (`SEOS_V2_GITHUB_PROJECT_OWNER` / `SEOS_V2_GITHUB_PROJECT_NUMBER`). Ingest still creates the SEOS epic; project sync fills `SEOS Job` + gate fields.

## Ingest workflow

`.github/workflows/seos-v2-ingest.yml` creates a draft managed epic on the control plane when an issue is opened with `seos:managed` (or that label is added). It does **not** approve plans, claim work, or invoke models.

Sync from SEOS:

```bash
bash scripts/sync-sandbox-v2.sh
```
