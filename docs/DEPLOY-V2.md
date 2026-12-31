# SEOS V2 control plane deploy (no Bedrock)

## Live (current)

- Control plane: `http://82.25.91.63:8788` (`SEOS_V2_MODE=opencode`)
- Flags: `SEOS_V2_OPENCODE_LIVE=1`, `SEOS_V2_CLAUDE_LIVE=1`, `SEOS_V2_CODEX_LIVE=1`, `SEOS_V2_GITHUB_LIVE=1`, `SEOS_V2_CEZAR_LIVE=1`
- Projects: `SEOS_V2_GITHUB_PROJECT_OWNER=mitchelldawkinsjr`, `SEOS_V2_GITHUB_PROJECT_NUMBER=3` → [SEOS V2 #3](https://github.com/users/mitchelldawkinsjr/projects/3)
- A10 approved 2026-12-01; owner matrix routes OpenCode Go / Claude Pro / ChatGPT Plus by role
- Private Cezar cockpit: compose service `seos-v2-cezar` (pin `cezar-run@0.20.0`, `CEZ_DRY_RUN=1`, loopback `127.0.0.1:4321` only)
- Runtime stays **OpenCode** until Cezar matrix GO (correlation idempotency/lookup still fail upstream)
- GitHub live path: HMAC webhook + token publish (not a GitHub App). Webhook: `/v1/webhooks/github` on sandbox repo
- Legacy SEOS remains at `https://seos.360web.cloud` / `:8787`
- Console: `http://82.25.91.63:8042`
- Execution: `SEOS_V2_EXECUTION=remote` — VPS schedules; attach Mac via `scripts/start-mac-worker-v2.sh` for heavy CLI/repo work (`SEOS_V2_EXECUTION=local` keeps CLIs on VPS)
- Intentionally OFF: Bedrock/Ergo, auto-merge, metered reserve, SEOS warming, paid route auto-enable

## Provider allowance spent

A spent subscription parks the workstream (`rate_limited` → waiting for the owner) instead of retrying. That holds for ChatGPT Plus and Cursor. Two providers switch by themselves:

- **Claude Pro**: a 5-hour limit retries the stream on GPT-6.2 Sol and keeps later Claude Pro launches on Sol until the window ends.
- **OpenCode Go** (5-hour, weekly or monthly cap, 429, empty balance): a hit retries the stream on Sonnet 5.5, or on GPT-6.2 Sol when Claude is limited too or Sonnet is going to review that stream, and keeps later OpenCode launches there. SEOS tries OpenCode again at the reset time the provider gives (at least once a day), or every hour when it gives none. A hit never counts as a failed launch or a defect, the stream's timeline shows each move, and Settings shows the next try. If every stand-in is spent as well, the stream parks until OpenCode is due another try.

To choose the stand-in yourself, or to cover ChatGPT Plus, set it in the Command Center's Settings, or in the VPS `.env` and restart, then resume any parked workstreams. It applies until you clear it, whether or not the limit has reset. The deploy script keeps these values across redeploys.

| Spent | Setting | Effect |
|---|---|---|
| Claude Pro | `SEOS_V2_REVIEWER_FALLBACK=codex` (or `opencode`) | Complex reviews and complex implementation → GPT-6.2 Sol (or GLM 5.3) |
| OpenCode Go | `SEOS_V2_OPENCODE_FALLBACK=codex` (or `claude`) | GLM 5.3 and DeepSeek Flash roles (daily implementation, verification author, routine work) → GPT-6.2 Sol (or Sonnet 5.5) |
| ChatGPT Plus | `SEOS_V2_CODEX_FALLBACK=claude` (or `opencode`) | GPT-6.2 Sol and Astra roles (routine reviews, architects, learning analyst) and any stand-in routed to Sol → Sonnet 5.5 (or GLM 5.3) |

```bash
ssh -i ~/.ssh/github_actions_deploy root@82.25.91.63 \
  'cd /opt/apps/seos-v2 && sed -i "/^SEOS_V2_OPENCODE_FALLBACK=/d" .env && echo SEOS_V2_OPENCODE_FALLBACK=codex >> .env && docker compose -f docker-compose.v2.yml up -d control-plane'
```

Clear the value (set it empty) when the allowance resets.

## Network exposure

- API `:8788` stays public: the GitHub webhook and repo ingest Actions call it. Workers connect over Tailscale (`http://100.108.78.46:8788`) so the bearer token never crosses the internet in cleartext; `start-mac-worker-v2.sh` warns otherwise.
- Console can be tailnet-only: `SEOS_CONSOLE_PUBLISH_BIND=100.108.78.46 npm run deploy:v2`. `SEOS_PUBLISH_BIND` does the same for the API, but breaks GitHub delivery unless you front it with TLS/Funnel.

## Local Docker

```bash
export CONTROL_PLANE_TOKEN=dev
export SEOS_V2_MODE=opencode
export SEOS_V2_OPENCODE_LIVE=0
export SEOS_V2_CEZAR_LIVE=1
export CEZAR_BASE_URL=http://cezar:4321
docker compose -f docker-compose.v2.yml up -d --build
curl -H "Authorization: Bearer dev" http://127.0.0.1:8788/healthz
curl -H "Authorization: Bearer dev" http://127.0.0.1:8788/v1/doctor
CEZAR_BASE_URL=http://127.0.0.1:4321 npm run probe:cezar
```

## VPS (mitch-cloud)

```bash
bash scripts/deploy-v2-control-plane.sh
```

Defaults: SSH `root@82.25.91.63` with `~/.ssh/github_actions_deploy`, deploy dir `/opt/apps/seos-v2`, OpenCode LIVE + GitHub LIVE + private Cezar LIVE (dry).

After deploy:

1. Prefer Tailscale/NPM with token auth (do not leave public without token).
2. Confirm doctor: `opencode_live`, `opencode_go_auth`, `github_live`, `cezar_pin`, `cezar_live`.
3. Optional: `bash scripts/sync-sandbox-v2.sh`

## Cezar matrix

```bash
# from a host that can reach the cockpit loopback (or SSH tunnel)
ssh -L 4321:127.0.0.1:4321 root@82.25.91.63
CEZAR_BASE_URL=http://127.0.0.1:4321 npm run probe:cezar
```

Do **not** flip `SEOS_V2_MODE=cezar` until `matrix-probe-result.json` reports `modeFlipReady: true` (requires `CEZ_DRY_RUN=0`). `matrixApiGo` alone is not enough while the cockpit is dry-run.

### Non-dry cockpit + live session UI

```bash
CEZ_DRY_RUN=0 CEZ_TERMINAL=1 npm run deploy:v2
# open UI via tunnel (cockpit is loopback-only on the VPS):
ssh -L 4321:127.0.0.1:4321 -i ~/.ssh/github_actions_deploy root@82.25.91.63
open http://127.0.0.1:4321/p/repo/
```

Before mode flip, in the cockpit: **Settings → Agents → Providers** authorize Claude (and/or OpenCode). OpenCode Go may also require allowing training-eligible endpoints in the [OpenCode org privacy settings](https://opencode.ai/console). Prefer `SEOS_V2_EXECUTION=local` when `SEOS_V2_MODE=cezar`.

## Restore drill

Automated (mock DB): included in `npm run verify:v2` via `scripts/e20-restore-drill.mjs`.

On VPS (volume-backed SQLite):

```bash
ssh root@82.25.91.63 'cd /opt/apps/seos-v2 && docker compose -f docker-compose.v2.yml exec -T control-plane \
  node -e "
  const fs=require(\"fs\");
  const src=\"/data/seos-v2.sqlite\";
  const bak=\"/data/seos-v2.sqlite.bak\";
  fs.copyFileSync(src, bak);
  console.log(JSON.stringify({ok:true,bytes:fs.statSync(bak).size}));
  "'
```

## GitHub live path (accepted)

SEOS V2 uses **HMAC webhook verification** (`X-Hub-Signature-256` + `GITHUB_WEBHOOK_SECRET`) and **token publish** (`GITHUB_TOKEN`/`GH_TOKEN`). A full GitHub App is optional and not required for sandbox operation.
