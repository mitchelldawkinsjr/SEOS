#!/usr/bin/env bash
# Attach this Mac as the V2 remote execution worker for a VPS control plane.
# Control plane must run with SEOS_V2_EXECUTION=remote.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# launchd has no shell profile: load settings from the worker env file when not exported.
# Keep launchd SEOS_WORKER_ID / SLOT (unique per agent) — worker.env must not clobber them.
ENV_FILE="${SEOS_WORKER_ENV_FILE:-$HOME/.seos/worker.env}"
if [ -z "${CONTROL_PLANE_URL:-}" ] && [ -f "${ENV_FILE}" ]; then
  _keep_id="${SEOS_WORKER_ID-}"
  _keep_slot="${SEOS_WORKER_SLOT-}"
  set -a
  # shellcheck disable=SC1090
  . "${ENV_FILE}"
  set +a
  if [ -n "${_keep_id}" ]; then export SEOS_WORKER_ID="${_keep_id}"; fi
  if [ -n "${_keep_slot}" ]; then export SEOS_WORKER_SLOT="${_keep_slot}"; fi
fi

: "${CONTROL_PLANE_URL:?Set CONTROL_PLANE_URL (Tailscale: http://100.108.78.46:8788)}"
: "${CONTROL_PLANE_TOKEN:?Set CONTROL_PLANE_TOKEN}"

case "${CONTROL_PLANE_URL}" in
  https://* | http://100.* | http://*.ts.net* | http://127.0.0.1* | http://localhost*) ;;
  *) echo "WARN: ${CONTROL_PLANE_URL} is plain HTTP over the internet; the token is sent in cleartext. Use the Tailscale address (http://100.108.78.46:8788)." >&2 ;;
esac

BASE_ID="${SEOS_WORKER_ID:-mac-$(hostname -s 2>/dev/null || echo local)}"
# Parallel workers: each gets its own id and its own git worktree per launch.
SLOTS="${SEOS_WORKER_SLOTS:-1}"
export SEOS_WORKER_V2="${SEOS_WORKER_V2:-1}"
export SEOS_V2_MODE="${SEOS_V2_MODE:-opencode}"
export SEOS_V2_OPENCODE_LIVE="${SEOS_V2_OPENCODE_LIVE:-1}"
export SEOS_V2_CLAUDE_LIVE="${SEOS_V2_CLAUDE_LIVE:-1}"
export SEOS_V2_CODEX_LIVE="${SEOS_V2_CODEX_LIVE:-1}"
export SEOS_POLL_MS="${SEOS_POLL_MS:-10000}"
export SEOS_HEARTBEAT_MS="${SEOS_HEARTBEAT_MS:-20000}"

# Map epic repos to local checkouts (comma-separated owner/repo:/abs/path).
if [ -z "${SEOS_WORKER_REPOS:-}" ] && [ -d "${HOME}/Projects/360web-lead-engine" ]; then
  export SEOS_WORKER_REPOS="mitchelldawkinsjr/360web-lead-engine:${HOME}/Projects/360web-lead-engine"
fi

echo "Repos: ${SEOS_WORKER_REPOS:-'(none — set SEOS_WORKER_REPOS or SEOS_WORKER_REPO_ROOT)'}"
WORKER="${ROOT}/packages/mac-worker/src/worker.mjs"

if [ "${SLOTS}" -le 1 ]; then
  export SEOS_WORKER_ID="${BASE_ID}"
  echo "Starting V2 mac-worker ${SEOS_WORKER_ID} → ${CONTROL_PLANE_URL}"
  exec node "${WORKER}"
fi

pids=()
trap 'kill "${pids[@]}" 2>/dev/null; wait' INT TERM
for i in $(seq 1 "${SLOTS}"); do
  echo "Starting V2 mac-worker ${BASE_ID}-${i} → ${CONTROL_PLANE_URL}"
  SEOS_WORKER_ID="${BASE_ID}-${i}" SEOS_WORKER_SLOT="${i}" node "${WORKER}" &
  pids+=("$!")
done
wait
