#!/usr/bin/env bash
# Deploy SEOS V2 control plane to mitch-cloud VPS (no Bedrock required).
# Default publish: 0.0.0.0:8788 -> container 8787 (legacy SEOS keeps :8787).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REMOTE_HOST="${SEOS_SSH_HOST:-root@82.25.91.63}"
SSH_IDENTITY="${SEOS_SSH_IDENTITY:-$HOME/.ssh/github_actions_deploy}"
DEPLOY_DIR="${SEOS_V2_DEPLOY_DIR:-/opt/apps/seos-v2}"
MODE="${SEOS_V2_MODE:-opencode}"
PUBLISH_PORT="${SEOS_PUBLISH_PORT:-8788}"
# API stays public by default: GitHub webhooks + Actions need it. Workers should use the
# Tailscale address. Console can be tailnet-only: SEOS_CONSOLE_PUBLISH_BIND=100.108.78.46
PUBLISH_BIND="${SEOS_PUBLISH_BIND:-0.0.0.0}"
CONSOLE_BIND="${SEOS_CONSOLE_PUBLISH_BIND:-0.0.0.0}"
CONSOLE_PORT="${SEOS_CONSOLE_PORT:-8042}"
TOKEN="${CONTROL_PLANE_TOKEN:-}"
PUBLIC_API_URL="${SEOS_V2_PUBLIC_URL:-http://82.25.91.63:${PUBLISH_PORT}}"
OPENCODE_LIVE="${SEOS_V2_OPENCODE_LIVE:-1}"
CLAUDE_LIVE="${SEOS_V2_CLAUDE_LIVE:-1}"
CODEX_LIVE="${SEOS_V2_CODEX_LIVE:-1}"
GITHUB_LIVE="${SEOS_V2_GITHUB_LIVE:-1}"
CEZAR_LIVE="${SEOS_V2_CEZAR_LIVE:-1}"
CEZAR_BASE_URL="${CEZAR_BASE_URL:-http://cezar:4321}"
CEZ_DRY_RUN="${CEZ_DRY_RUN:-1}"
CEZ_TERMINAL="${CEZ_TERMINAL:-0}"
# When flipping to non-dry Cezar as active runtime, prefer local execution on VPS.
if [ "$MODE" = "cezar" ] && [ -z "${SEOS_V2_EXECUTION_SET:-}" ]; then
  SEOS_V2_EXECUTION="${SEOS_V2_EXECUTION:-local}"
fi
SANDBOX_REPO="${SEOS_V2_SANDBOX_REPO:-mitchelldawkinsjr/seos-v2-sandbox}"
GITHUB_OWNER="${SEOS_GITHUB_OWNER:-mitchelldawkinsjr}"
PROJECT_OWNER="${SEOS_V2_GITHUB_PROJECT_OWNER:-mitchelldawkinsjr}"
PROJECT_NUMBER="${SEOS_V2_GITHUB_PROJECT_NUMBER:-3}"

SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o IdentitiesOnly=yes -i "$SSH_IDENTITY")

echo "Checking SSH ${REMOTE_HOST}..."
ssh "${SSH_OPTS[@]}" "$REMOTE_HOST" 'echo ok'

# Reuse legacy SEOS token if caller did not pass one (never echo it).
if [ -z "$TOKEN" ]; then
  TOKEN="$(ssh "${SSH_OPTS[@]}" "$REMOTE_HOST" "awk -F= '/^CONTROL_PLANE_TOKEN=/{print substr(\$0,index(\$0,\"=\")+1); exit}' /opt/apps/seos/.env")"
fi
if [ -z "$TOKEN" ]; then
  echo "ERROR: no CONTROL_PLANE_TOKEN available"
  exit 1
fi

GITHUB_TOKEN_VALUE="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
if [ -z "$GITHUB_TOKEN_VALUE" ] && command -v gh >/dev/null 2>&1; then
  GITHUB_TOKEN_VALUE="$(gh auth token 2>/dev/null || true)"
fi

# Stable webhook secret (generate once, reuse from remote .env when present).
WEBHOOK_SECRET="${GITHUB_WEBHOOK_SECRET:-}"
if [ -z "$WEBHOOK_SECRET" ]; then
  WEBHOOK_SECRET="$(ssh "${SSH_OPTS[@]}" "$REMOTE_HOST" "awk -F= '/^GITHUB_WEBHOOK_SECRET=/{print substr(\$0,index(\$0,\"=\")+1); exit}' '${DEPLOY_DIR}/.env' 2>/dev/null || true")"
fi
if [ -z "$WEBHOOK_SECRET" ]; then
  WEBHOOK_SECRET="$(openssl rand -hex 24)"
fi

# Provider fallbacks are set by hand while an allowance is spent: carry them across redeploys.
remote_env() { ssh "${SSH_OPTS[@]}" "$REMOTE_HOST" "awk -F= '/^$1=/{print substr(\$0,index(\$0,\"=\")+1); exit}' '${DEPLOY_DIR}/.env' 2>/dev/null || true"; }
REVIEWER_FALLBACK="${SEOS_V2_REVIEWER_FALLBACK-$(remote_env SEOS_V2_REVIEWER_FALLBACK)}"
OPENCODE_FALLBACK="${SEOS_V2_OPENCODE_FALLBACK-$(remote_env SEOS_V2_OPENCODE_FALLBACK)}"
CODEX_FALLBACK="${SEOS_V2_CODEX_FALLBACK-$(remote_env SEOS_V2_CODEX_FALLBACK)}"
# Owner switches: carry across redeploys instead of resetting to the default.
CURSOR_LIVE="${SEOS_V2_CURSOR_LIVE-$(remote_env SEOS_V2_CURSOR_LIVE)}"
MILESTONE_AUTO_APPROVE="${SEOS_V2_MILESTONE_AUTO_APPROVE-$(remote_env SEOS_V2_MILESTONE_AUTO_APPROVE)}"
STEWARD_ACTORS="${SEOS_V2_STEWARD_ACTORS-$(remote_env SEOS_V2_STEWARD_ACTORS)}"
STEWARD_MAX_FIXUPS="${SEOS_V2_STEWARD_MAX_FIXUPS-$(remote_env SEOS_V2_STEWARD_MAX_FIXUPS)}"
# Cloud workers (docs/CLOUD-WORKERS.md): carried from the remote .env like the steward settings.
CLOUD_STEWARD_ACTOR="${SEOS_V2_CLOUD_STEWARD_ACTOR-$(remote_env SEOS_V2_CLOUD_STEWARD_ACTOR)}"
CLOUD_SILENCE_S="${SEOS_V2_CLOUD_SILENCE_S-$(remote_env SEOS_V2_CLOUD_SILENCE_S)}"
CLOUD_HARD_MAX_S="${SEOS_V2_CLOUD_HARD_MAX_S-$(remote_env SEOS_V2_CLOUD_HARD_MAX_S)}"
CLOUD_RESCUE_HOLD_S="${SEOS_V2_CLOUD_RESCUE_HOLD_S-$(remote_env SEOS_V2_CLOUD_RESCUE_HOLD_S)}"
CLOUD_MAX_RESCUES="${SEOS_V2_CLOUD_MAX_RESCUES-$(remote_env SEOS_V2_CLOUD_MAX_RESCUES)}"
CLOUD_IMPROVEMENTS_REPO="${SEOS_V2_CLOUD_IMPROVEMENTS_REPO-$(remote_env SEOS_V2_CLOUD_IMPROVEMENTS_REPO)}"
CLOUD_IMPROVEMENT_EVERY_H="${SEOS_V2_CLOUD_IMPROVEMENT_EVERY_H-$(remote_env SEOS_V2_CLOUD_IMPROVEMENT_EVERY_H)}"
# Plane integration: set by hand in the remote .env and kept from there only (a local shell's key is never uploaded).
PLANE_API_KEY_VALUE="$(remote_env PLANE_API_KEY)"
PLANE_WORKSPACE_SLUG_VALUE="$(remote_env PLANE_WORKSPACE_SLUG)"
PLANE_API_BASE_URL_VALUE="$(remote_env PLANE_API_BASE_URL)"
PLANE_SYNC_VALUE="$(remote_env SEOS_V2_PLANE_SYNC)"

# Slack webhook is set by hand in the remote .env: carry it across redeploys.
SLACK_WEBHOOK_URL="${SEOS_SLACK_WEBHOOK_URL:-}"
if [ -z "$SLACK_WEBHOOK_URL" ]; then
  SLACK_WEBHOOK_URL="$(ssh "${SSH_OPTS[@]}" "$REMOTE_HOST" "awk -F= '/^SEOS_SLACK_WEBHOOK_URL=/{print substr(\$0,index(\$0,\"=\")+1); exit}' '${DEPLOY_DIR}/.env' 2>/dev/null || true")"
fi

echo "Preparing OpenCode auth home for VPS mount..."
STAGE="${ROOT}/.opencode-home"
mkdir -p "${STAGE}/.config" "${STAGE}/.local/share"
if [ -d "${HOME}/.config/opencode" ]; then
  rsync -a --delete "${HOME}/.config/opencode/" "${STAGE}/.config/opencode/"
fi
if [ -d "${HOME}/.local/share/opencode" ]; then
  # Skip huge snapshot trees and live SQLite sidecars; keep DB + auth-bearing files.
  rsync -a --delete \
    --exclude 'snapshot/' \
    --exclude 'opencode.db-shm' \
    --exclude 'opencode.db-wal' \
    "${HOME}/.local/share/opencode/" "${STAGE}/.local/share/opencode/"
fi
# Ensure staged sidecars never exist even if a prior sync left them.
rm -f "${STAGE}/.local/share/opencode/opencode.db-shm" \
  "${STAGE}/.local/share/opencode/opencode.db-wal"

echo "Preparing Claude auth home for VPS mount..."
CLAUDE_STAGE="${ROOT}/.claude-home"
mkdir -p "${CLAUDE_STAGE}"
if [ -d "${HOME}/.claude" ]; then
  rsync -a --delete \
    --exclude 'projects/' \
    --exclude 'file-history/' \
    --exclude 'shell-snapshots/' \
    --exclude 'session-env/' \
    --exclude 'downloads/' \
    --exclude 'cache/' \
    --exclude 'debug/' \
    "${HOME}/.claude/" "${CLAUDE_STAGE}/"
fi

echo "Preparing Codex auth home for VPS mount..."
CODEX_STAGE="${ROOT}/.codex-home"
mkdir -p "${CODEX_STAGE}"
if [ -d "${HOME}/.codex" ]; then
  rsync -a --delete \
    --exclude 'tmp/' \
    --exclude '.tmp/' \
    --exclude 'sessions/' \
    --exclude 'log/' \
    --exclude 'shell_snapshots/' \
    --exclude 'cache/' \
    --exclude '*.sqlite-shm' \
    --exclude '*.sqlite-wal' \
    "${HOME}/.codex/" "${CODEX_STAGE}/"
fi
rm -f "${CODEX_STAGE}"/*.sqlite-shm "${CODEX_STAGE}"/*.sqlite-wal

echo "Syncing V2 compose context to ${REMOTE_HOST}:${DEPLOY_DIR}"
ssh "${SSH_OPTS[@]}" "$REMOTE_HOST" "mkdir -p '${DEPLOY_DIR}' '${DEPLOY_DIR}/.opencode-home' '${DEPLOY_DIR}/.claude-home' '${DEPLOY_DIR}/.codex-home'"

rsync -az --delete \
  -e "ssh ${SSH_OPTS[*]}" \
  --exclude 'node_modules' \
  --exclude '.git' \
  --exclude 'packages/*/node_modules' \
  --exclude 'packages/control-plane/data' \
  --exclude 'coverage' \
  "${ROOT}/package.json" \
  "${ROOT}/docker-compose.v2.yml" \
  "${ROOT}/packages" \
  "${ROOT}/docs" \
  "${ROOT}/scripts" \
  "${REMOTE_HOST}:${DEPLOY_DIR}/"

# Clear remote live sqlite sidecars before sync (rsync can choke on active WAL/SHM).
ssh "${SSH_OPTS[@]}" "$REMOTE_HOST" \
  "rm -f '${DEPLOY_DIR}/.opencode-home/.local/share/opencode/opencode.db-shm' \
         '${DEPLOY_DIR}/.opencode-home/.local/share/opencode/opencode.db-wal'"

rsync -az --delete \
  -e "ssh ${SSH_OPTS[*]}" \
  --exclude 'opencode.db-shm' \
  --exclude 'opencode.db-wal' \
  "${STAGE}/" \
  "${REMOTE_HOST}:${DEPLOY_DIR}/.opencode-home/"

rsync -az --delete \
  -e "ssh ${SSH_OPTS[*]}" \
  "${CLAUDE_STAGE}/" \
  "${REMOTE_HOST}:${DEPLOY_DIR}/.claude-home/"

rsync -az --delete \
  -e "ssh ${SSH_OPTS[*]}" \
  "${CODEX_STAGE}/" \
  "${REMOTE_HOST}:${DEPLOY_DIR}/.codex-home/"

ssh "${SSH_OPTS[@]}" "$REMOTE_HOST" \
  TOKEN="$TOKEN" MODE="$MODE" PUBLISH_PORT="$PUBLISH_PORT" CONSOLE_PORT="$CONSOLE_PORT" \
  PUBLISH_BIND="$PUBLISH_BIND" CONSOLE_BIND="$CONSOLE_BIND" \
  PUBLIC_API_URL="$PUBLIC_API_URL" DEPLOY_DIR="$DEPLOY_DIR" \
  OPENCODE_LIVE="$OPENCODE_LIVE" CLAUDE_LIVE="$CLAUDE_LIVE" CODEX_LIVE="$CODEX_LIVE" \
  GITHUB_LIVE="$GITHUB_LIVE" \
  CEZAR_LIVE="$CEZAR_LIVE" CEZAR_BASE_URL="$CEZAR_BASE_URL" CEZ_DRY_RUN="$CEZ_DRY_RUN" \
  CEZ_TERMINAL="$CEZ_TERMINAL" \
  GITHUB_TOKEN_VALUE="$GITHUB_TOKEN_VALUE" WEBHOOK_SECRET="$WEBHOOK_SECRET" \
  SLACK_WEBHOOK_URL="$SLACK_WEBHOOK_URL" REVIEWER_FALLBACK="$REVIEWER_FALLBACK" OPENCODE_FALLBACK="$OPENCODE_FALLBACK" CODEX_FALLBACK="$CODEX_FALLBACK" CURSOR_LIVE="${CURSOR_LIVE:-0}" MILESTONE_AUTO_APPROVE="${MILESTONE_AUTO_APPROVE:-0}" CONSOLE_PUBLIC_URL="${SEOS_V2_CONSOLE_PUBLIC_URL:-http://82.25.91.63:${CONSOLE_PORT}}" \
  GITHUB_OWNER="$GITHUB_OWNER" PROJECT_OWNER="$PROJECT_OWNER" PROJECT_NUMBER="$PROJECT_NUMBER" \
  STEWARD_ACTORS="$STEWARD_ACTORS" STEWARD_MAX_FIXUPS="$STEWARD_MAX_FIXUPS" \
  CLOUD_STEWARD_ACTOR="$CLOUD_STEWARD_ACTOR" CLOUD_SILENCE_S="$CLOUD_SILENCE_S" CLOUD_HARD_MAX_S="$CLOUD_HARD_MAX_S" \
  CLOUD_RESCUE_HOLD_S="$CLOUD_RESCUE_HOLD_S" CLOUD_MAX_RESCUES="$CLOUD_MAX_RESCUES" \
  CLOUD_IMPROVEMENTS_REPO="$CLOUD_IMPROVEMENTS_REPO" CLOUD_IMPROVEMENT_EVERY_H="$CLOUD_IMPROVEMENT_EVERY_H" \
  PLANE_API_KEY_VALUE="$PLANE_API_KEY_VALUE" PLANE_WORKSPACE_SLUG_VALUE="$PLANE_WORKSPACE_SLUG_VALUE" \
  PLANE_API_BASE_URL_VALUE="${PLANE_API_BASE_URL_VALUE:-https://api.plane.so}" PLANE_SYNC_VALUE="${PLANE_SYNC_VALUE:-1}" \
  SEOS_V2_SCHEDULER_AUTO="${SEOS_V2_SCHEDULER_AUTO:-1}" \
  SEOS_V2_SCHEDULER_INTERVAL_MS="${SEOS_V2_SCHEDULER_INTERVAL_MS:-15000}" \
  SEOS_V2_EXECUTION="${SEOS_V2_EXECUTION:-remote}" \
  bash -s <<'EOF'
set -euo pipefail
cd "$DEPLOY_DIR"
test -f docker-compose.v2.yml
test -d packages/control-plane
test -d packages/console
test -d packages/adapter-cezar
test -d docs/specs/seos-v2
umask 077
# Write the new settings beside the live .env and swap them in only once the whole file was
# written, so a missing value stops the deploy with the old .env still in place.
cat > .env.next <<ENV
PORT=8787
SEOS_PUBLISH_PORT=${PUBLISH_PORT}
SEOS_PUBLISH_BIND=${PUBLISH_BIND}
SEOS_CONSOLE_PUBLISH_BIND=${CONSOLE_BIND}
SEOS_CONSOLE_PORT=${CONSOLE_PORT}
CONTROL_PLANE_TOKEN=${TOKEN}
CONSOLE_API_URL=${PUBLIC_API_URL}
SEOS_V2_ENABLED=1
SEOS_V2_MODE=${MODE}
SEOS_V2_OPENCODE_LIVE=${OPENCODE_LIVE}
SEOS_V2_CLAUDE_LIVE=${CLAUDE_LIVE}
SEOS_V2_CODEX_LIVE=${CODEX_LIVE}
SEOS_V2_GITHUB_LIVE=${GITHUB_LIVE}
SEOS_V2_CEZAR_LIVE=${CEZAR_LIVE}
CEZAR_BASE_URL=${CEZAR_BASE_URL}
CEZAR_CORRELATION_STORE=/data/cezar-correlation.json
CEZ_DRY_RUN=${CEZ_DRY_RUN}
CEZ_TERMINAL=${CEZ_TERMINAL}
SEOS_OPENCODE_HOME=./.opencode-home
SEOS_CLAUDE_HOME=./.claude-home
SEOS_CODEX_HOME=./.codex-home
SEOS_V2_EXECUTION=${SEOS_V2_EXECUTION}
GITHUB_TOKEN=${GITHUB_TOKEN_VALUE}
GH_TOKEN=${GITHUB_TOKEN_VALUE}
GITHUB_WEBHOOK_SECRET=${WEBHOOK_SECRET}
SEOS_SLACK_WEBHOOK_URL=${SLACK_WEBHOOK_URL}
SEOS_V2_REVIEWER_FALLBACK=${REVIEWER_FALLBACK}
SEOS_V2_OPENCODE_FALLBACK=${OPENCODE_FALLBACK}
SEOS_V2_CODEX_FALLBACK=${CODEX_FALLBACK}
SEOS_V2_CURSOR_LIVE=${CURSOR_LIVE}
SEOS_V2_CONSOLE_URL=${CONSOLE_PUBLIC_URL}
SEOS_GITHUB_OWNER=${GITHUB_OWNER}
SEOS_V2_GITHUB_PROJECT_OWNER=${PROJECT_OWNER}
SEOS_V2_GITHUB_PROJECT_NUMBER=${PROJECT_NUMBER}
SEOS_CORS_ORIGIN=*
SEOS_DATA_DIR=/data
SEOS_V2_DB=/data/seos-v2.sqlite
SEOS_V2_SCHEDULER_AUTO=${SEOS_V2_SCHEDULER_AUTO:-1}
SEOS_V2_SCHEDULER_INTERVAL_MS=${SEOS_V2_SCHEDULER_INTERVAL_MS:-15000}
SEOS_V2_MILESTONE_AUTO_APPROVE=${MILESTONE_AUTO_APPROVE}
SEOS_V2_EXECUTION=${SEOS_V2_EXECUTION:-remote}
PLANE_API_KEY=${PLANE_API_KEY_VALUE}
PLANE_WORKSPACE_SLUG=${PLANE_WORKSPACE_SLUG_VALUE}
PLANE_API_BASE_URL=${PLANE_API_BASE_URL_VALUE}
SEOS_V2_PLANE_SYNC=${PLANE_SYNC_VALUE}
SEOS_V2_STEWARD_ACTORS=${STEWARD_ACTORS}
SEOS_V2_STEWARD_MAX_FIXUPS=${STEWARD_MAX_FIXUPS}
SEOS_V2_CLOUD_STEWARD_ACTOR=${CLOUD_STEWARD_ACTOR}
SEOS_V2_CLOUD_SILENCE_S=${CLOUD_SILENCE_S}
SEOS_V2_CLOUD_HARD_MAX_S=${CLOUD_HARD_MAX_S}
SEOS_V2_CLOUD_RESCUE_HOLD_S=${CLOUD_RESCUE_HOLD_S}
SEOS_V2_CLOUD_MAX_RESCUES=${CLOUD_MAX_RESCUES}
SEOS_V2_CLOUD_IMPROVEMENTS_REPO=${CLOUD_IMPROVEMENTS_REPO}
SEOS_V2_CLOUD_IMPROVEMENT_EVERY_H=${CLOUD_IMPROVEMENT_EVERY_H}
ENV
mv .env.next .env
API_HOST="${PUBLISH_BIND/0.0.0.0/127.0.0.1}"
CONSOLE_HOST="${CONSOLE_BIND/0.0.0.0/127.0.0.1}"
docker compose -f docker-compose.v2.yml build
docker compose -f docker-compose.v2.yml up -d
docker compose -f docker-compose.v2.yml ps
# Wait for Cezar health on loopback, then doctor.
for i in $(seq 1 40); do
  if curl -fsS http://127.0.0.1:4321/api/v1/health >/dev/null 2>&1; then break; fi
  sleep 2
done
curl -fsS http://127.0.0.1:4321/api/v1/health | head -c 400; echo
curl -fsS -H "Authorization: Bearer ${TOKEN}" http://${API_HOST}:${PUBLISH_PORT}/healthz
curl -fsS -H "Authorization: Bearer ${TOKEN}" http://${API_HOST}:${PUBLISH_PORT}/v1/doctor
curl -fsS -o /dev/null -w "console:%{http_code}\n" http://${CONSOLE_HOST}:${CONSOLE_PORT}/
EOF

# Ensure sandbox repo webhook points at V2 API with HMAC secret.
if [ -n "$GITHUB_TOKEN_VALUE" ] && command -v gh >/dev/null 2>&1; then
  echo "Ensuring GitHub webhook on ${SANDBOX_REPO}..."
  HOOK_URL="${PUBLIC_API_URL%/}/v1/webhooks/github"
  EXISTING="$(gh api "repos/${SANDBOX_REPO}/hooks" --jq ".[] | select(.config.url==\"${HOOK_URL}\") | .id" 2>/dev/null || true)"
  if [ -n "$EXISTING" ]; then
    gh api -X PATCH "repos/${SANDBOX_REPO}/hooks/${EXISTING}" \
      -f 'config[url]='"$HOOK_URL" \
      -f 'config[content_type]=json' \
      -f 'config[secret]='"$WEBHOOK_SECRET" \
      -F 'config[insecure_ssl]=0' \
      -f 'events[]=issues' -f 'events[]=issue_comment' -f 'events[]=pull_request' \
      -F active=true >/dev/null
    echo "Updated webhook id=${EXISTING}"
  else
    gh api -X POST "repos/${SANDBOX_REPO}/hooks" \
      -f 'name=web' \
      -f 'config[url]='"$HOOK_URL" \
      -f 'config[content_type]=json' \
      -f 'config[secret]='"$WEBHOOK_SECRET" \
      -F 'config[insecure_ssl]=0' \
      -f 'events[]=issues' -f 'events[]=issue_comment' -f 'events[]=pull_request' \
      -F active=true >/dev/null
    echo "Created webhook -> ${HOOK_URL}"
  fi
else
  echo "WARN: skip webhook upsert (no gh token)"
fi

echo "API:     ${PUBLIC_API_URL}"
echo "Console: http://82.25.91.63:${CONSOLE_PORT}"
echo "OpenCode LIVE=${OPENCODE_LIVE}  Claude LIVE=${CLAUDE_LIVE}  Codex LIVE=${CODEX_LIVE}  GitHub LIVE=${GITHUB_LIVE}  Cezar LIVE=${CEZAR_LIVE} (dry=${CEZ_DRY_RUN}, mode=${MODE})"
echo "GitHub Project: ${PROJECT_OWNER}/projects/${PROJECT_NUMBER}"
