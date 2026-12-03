#!/usr/bin/env bash
# Launch SEOS V2 control plane (default OpenCode mode; live Go opt-in).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

export SEOS_V2_ENABLED="${SEOS_V2_ENABLED:-1}"
export SEOS_V2_MODE="${SEOS_V2_MODE:-opencode}"
export SEOS_V2_OPENCODE_LIVE="${SEOS_V2_OPENCODE_LIVE:-0}"
export CONTROL_PLANE_TOKEN="${CONTROL_PLANE_TOKEN:-dev}"
export PORT="${PORT:-8787}"
export SEOS_DATA_DIR="${SEOS_DATA_DIR:-$ROOT/packages/control-plane/data}"

mkdir -p "$SEOS_DATA_DIR"

echo "Installing workspace deps (if needed)..."
npm install --silent

echo "Validating V2 build pack..."
python3 docs/specs/seos-v2/tools/validate_pack.py

echo "Running contract + V2 acceptance tests..."
node --test packages/execution-contracts/test/*.test.mjs packages/control-plane/test/v2/*.test.mjs

echo "Starting control plane on :$PORT (token=$CONTROL_PLANE_TOKEN, mode=$SEOS_V2_MODE, opencode_live=$SEOS_V2_OPENCODE_LIVE)..."
cd packages/control-plane
exec node src/server.mjs
