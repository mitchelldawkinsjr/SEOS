#!/usr/bin/env bash
# Wire any GitHub repo for SEOS V2 managed epics (labels, ingest workflow, secrets, webhook).
#
# Usage:
#   ./scripts/wire-seos-v2-repo.sh owner/repo
#   ./scripts/wire-seos-v2-repo.sh owner/repo --issue 1
#   CONTROL_PLANE_URL=http://82.25.91.63:8788 ./scripts/wire-seos-v2-repo.sh owner/repo
#
# Env (optional):
#   CONTROL_PLANE_URL          default http://82.25.91.63:8788
#   CONTROL_PLANE_TOKEN        if unset, read from VPS /opt/apps/seos-v2/.env
#   GITHUB_WEBHOOK_SECRET      if unset, read from VPS .env
#   SEOS_SSH_HOST              default root@82.25.91.63
#   SEOS_SSH_IDENTITY          default ~/.ssh/github_actions_deploy
#   SEOS_V2_MODE               default opencode
#   SEOS_PARENT_REPO           default mitchelldawkinsjr/SEOS
#   SEOS_SKIP_WEBHOOK=1        skip webhook upsert
#   SEOS_SKIP_SECRETS=1        skip secret writes (workflow/vars/labels only)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
INGEST_SRC="$ROOT/docs/specs/seos-v2/sandbox/seos-v2-ingest.yml"
REMOTE_HOST="${SEOS_SSH_HOST:-root@82.25.91.63}"
SSH_IDENTITY="${SEOS_SSH_IDENTITY:-$HOME/.ssh/github_actions_deploy}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o IdentitiesOnly=yes -i "$SSH_IDENTITY")
PUBLIC_API="${CONTROL_PLANE_URL:-http://82.25.91.63:8788}"
MODE="${SEOS_V2_MODE:-opencode}"
PARENT="${SEOS_PARENT_REPO:-mitchelldawkinsjr/SEOS}"
ISSUE=""

usage() {
  sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

REPO=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage 0 ;;
    --issue)
      ISSUE="${2:-}"
      shift 2
      ;;
    --skip-webhook) SEOS_SKIP_WEBHOOK=1; shift ;;
    --skip-secrets) SEOS_SKIP_SECRETS=1; shift ;;
    -*)
      echo "Unknown flag: $1" >&2
      usage 1
      ;;
    *)
      if [ -n "$REPO" ]; then
        echo "Unexpected arg: $1" >&2
        usage 1
      fi
      REPO="$1"
      shift
      ;;
  esac
done

if [ -z "$REPO" ] || ! [[ "$REPO" =~ ^[^/]+/[^/]+$ ]]; then
  echo "ERROR: pass owner/repo (got: ${REPO:-empty})" >&2
  usage 1
fi
if [ ! -f "$INGEST_SRC" ]; then
  echo "ERROR: missing ingest workflow at $INGEST_SRC" >&2
  exit 1
fi
command -v gh >/dev/null || { echo "ERROR: gh required"; exit 1; }
command -v python3 >/dev/null || { echo "ERROR: python3 required"; exit 1; }

echo "Wiring SEOS V2 on ${REPO}"
gh repo view "$REPO" >/dev/null

b64_file() {
  python3 -c 'import base64,pathlib,sys; print(base64.b64encode(pathlib.Path(sys.argv[1]).read_bytes()).decode())' "$1"
}

put_file() {
  local path="$1" local_file="$2" message="$3"
  local b64 sha
  b64="$(b64_file "$local_file")"
  sha="$(gh api "repos/${REPO}/contents/${path}" --jq .sha 2>/dev/null || true)"
  if [ -n "${sha:-}" ]; then
    gh api -X PUT "repos/${REPO}/contents/${path}" \
      -f message="$message" -f content="$b64" -f sha="$sha" >/dev/null
  else
    gh api -X PUT "repos/${REPO}/contents/${path}" \
      -f message="$message" -f content="$b64" >/dev/null
  fi
  echo "  synced ${path}"
}

ensure_label() {
  local name="$1" color="$2" desc="$3"
  if gh label list -R "$REPO" --json name --jq '.[].name' | grep -Fxq "$name"; then
    gh label edit "$name" -R "$REPO" --color "$color" --description "$desc" >/dev/null || true
  else
    gh label create "$name" -R "$REPO" --color "$color" --description "$desc" >/dev/null
  fi
  echo "  label ${name}"
}

remote_env() {
  local key="$1"
  ssh "${SSH_OPTS[@]}" "$REMOTE_HOST" \
    "awk -F= -v k='$key' '\$1==k {print substr(\$0,index(\$0,\"=\")+1); exit}' /opt/apps/seos-v2/.env 2>/dev/null || true"
}

echo "== labels =="
ensure_label "seos:managed" "0052CC" "SEOS V2 managed epic/workstream"
ensure_label "seos:blocked" "D93F0B" "Blocked on dependency or human gate"
ensure_label "seos:review" "FBCA04" "Awaiting human review"
ensure_label "seos:paused" "BFDADC" "Paused / waiting quota or message"

echo "== ingest workflow =="
put_file ".github/workflows/seos-v2-ingest.yml" "$INGEST_SRC" \
  "ci: SEOS V2 ingest for seos:managed issues"

echo "== repo variables =="
gh variable set SEOS_V2_ENABLED -R "$REPO" -b "1"
gh variable set SEOS_V2_MODE -R "$REPO" -b "$MODE"
gh variable set SEOS_PARENT_REPO -R "$REPO" -b "$PARENT"
echo "  SEOS_V2_ENABLED=1 SEOS_V2_MODE=${MODE} SEOS_PARENT_REPO=${PARENT}"

if [ "${SEOS_SKIP_SECRETS:-0}" != "1" ]; then
  echo "== secrets =="
  TOKEN="${CONTROL_PLANE_TOKEN:-}"
  if [ -z "$TOKEN" ]; then
    TOKEN="$(remote_env CONTROL_PLANE_TOKEN)"
  fi
  if [ -z "$TOKEN" ]; then
    echo "ERROR: CONTROL_PLANE_TOKEN unset and VPS .env unavailable" >&2
    exit 1
  fi
  printf '%s' "$TOKEN" | gh secret set CONTROL_PLANE_TOKEN -R "$REPO"
  printf '%s' "${PUBLIC_API%/}" | gh secret set CONTROL_PLANE_URL -R "$REPO"
  echo "  CONTROL_PLANE_URL=${PUBLIC_API%/}"
  echo "  CONTROL_PLANE_TOKEN=<set>"
else
  echo "== secrets skipped =="
fi

if [ "${SEOS_SKIP_WEBHOOK:-0}" != "1" ]; then
  echo "== webhook =="
  WEBHOOK_SECRET="${GITHUB_WEBHOOK_SECRET:-}"
  if [ -z "$WEBHOOK_SECRET" ]; then
    WEBHOOK_SECRET="$(remote_env GITHUB_WEBHOOK_SECRET)"
  fi
  if [ -z "$WEBHOOK_SECRET" ]; then
    echo "WARN: no GITHUB_WEBHOOK_SECRET — skipping webhook" >&2
  else
    HOOK_URL="${PUBLIC_API%/}/v1/webhooks/github"
    EXISTING="$(gh api "repos/${REPO}/hooks" --jq ".[] | select(.config.url==\"${HOOK_URL}\") | .id" 2>/dev/null || true)"
    if [ -n "${EXISTING:-}" ]; then
      gh api -X PATCH "repos/${REPO}/hooks/${EXISTING}" \
        -f "config[url]=${HOOK_URL}" \
        -f 'config[content_type]=json' \
        -f "config[secret]=${WEBHOOK_SECRET}" \
        -F 'config[insecure_ssl]=0' \
        -f 'events[]=issues' -f 'events[]=issue_comment' -f 'events[]=pull_request' \
        -F active=true >/dev/null
      echo "  updated webhook id=${EXISTING}"
    else
      gh api -X POST "repos/${REPO}/hooks" \
        -f 'name=web' \
        -f "config[url]=${HOOK_URL}" \
        -f 'config[content_type]=json' \
        -f "config[secret]=${WEBHOOK_SECRET}" \
        -F 'config[insecure_ssl]=0' \
        -f 'events[]=issues' -f 'events[]=issue_comment' -f 'events[]=pull_request' \
        -F active=true >/dev/null
      echo "  created webhook -> ${HOOK_URL}"
    fi
  fi
else
  echo "== webhook skipped =="
fi

if [ -n "$ISSUE" ]; then
  echo "== label issue #${ISSUE} seos:managed =="
  gh issue edit "$ISSUE" -R "$REPO" --add-label "seos:managed"
  echo "  labeled (ingest workflow should create/link a draft epic)"
fi

echo
echo "OK wired ${REPO}"
echo "Next: open/label an issue with seos:managed, approve M0 plan on http://82.25.91.63:8042"
echo "Optional project sync: POST /v1/github/project/sync with epicId after ingest."
