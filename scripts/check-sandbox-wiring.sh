#!/usr/bin/env bash
# Verify seos-v2-sandbox wiring artifacts (cannot read secret values).
set -euo pipefail
REPO="${SEOS_V2_SANDBOX_REPO:-mitchelldawkinsjr/seos-v2-sandbox}"

echo "== workflow =="
gh api "repos/${REPO}/contents/.github/workflows/seos-v2-ingest.yml" --jq .name

echo "== variables =="
gh variable list -R "$REPO"

echo "== secrets (names only) =="
gh secret list -R "$REPO"

echo
echo "Manual: CONTROL_PLANE_URL must be reachable from GitHub-hosted runners (not 127.0.0.1)."
echo "After VPS deploy, update the secret then open a seos:managed issue to test ingest."
