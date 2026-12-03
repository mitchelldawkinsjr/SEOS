#!/usr/bin/env bash
# Push sandbox wiring into mitchelldawkinsjr/seos-v2-sandbox (README + full SEOS wire).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="${SEOS_V2_SANDBOX_REPO:-mitchelldawkinsjr/seos-v2-sandbox}"
SRC="$ROOT/docs/specs/seos-v2/sandbox"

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
  echo "synced ${path}"
}

# Full managed-mode wire (labels, ingest, vars, secrets, webhook).
bash "$ROOT/scripts/wire-seos-v2-repo.sh" "$REPO"

# Sandbox-only README + OpenCode live var.
put_file "README.md" "$SRC/README.md" "docs: SEOS V2 sandbox wiring (OpenCode mode)"
gh variable set SEOS_V2_OPENCODE_LIVE -R "$REPO" -b "0"

echo "OK sandbox sync ${REPO}"
