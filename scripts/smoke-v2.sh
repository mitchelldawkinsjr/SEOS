#!/usr/bin/env bash
set -euo pipefail
BASE="${1:-http://127.0.0.1:8787}"
AUTH="Authorization: Bearer ${CONTROL_PLANE_TOKEN:-dev}"
STAMP=$(date +%s)

echo "== health =="
curl -sf "$BASE/healthz" | tee /tmp/seos-health.json
echo

echo "== portfolio =="
curl -sf -H "$AUTH" "$BASE/v1/portfolio" | tee /tmp/seos-portfolio.json
echo

echo "== create epic =="
EPIC=$(curl -sf -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"title\":\"V2 smoke epic $STAMP\",\"objective\":\"Prove managed plan + claim path\"}" \
  "$BASE/v1/epics")
echo "$EPIC" | tee /tmp/seos-epic.json
EPIC_ID=$(node -e "const j=JSON.parse(require('fs').readFileSync('/tmp/seos-epic.json','utf8')); process.stdout.write(j.epic.id)")

echo "== propose plan =="
# Unique scope globs per run so leftover leases from prior smokes cannot E03-block.
curl -sf -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"plan\":{\"objective\":\"Prove managed plan + claim path\",\"workstreams\":[{\"key\":\"A\",\"title\":\"Contracts\",\"role\":\"backend\",\"scopeGlobs\":[\"tmp/smoke-$STAMP/a/**\"]},{\"key\":\"B\",\"title\":\"UI\",\"role\":\"frontend\",\"scopeGlobs\":[\"tmp/smoke-$STAMP/b/**\"]}],\"dependencies\":[{\"from\":\"A\",\"to\":\"B\",\"condition\":\"merged\"}]}}" \
  "$BASE/v1/epics/$EPIC_ID/plan" | tee /tmp/seos-plan.json
echo

DIGEST=$(node -e "const j=JSON.parse(require('fs').readFileSync('/tmp/seos-plan.json','utf8')); process.stdout.write(j.epic.plans[0].digest)")

echo "== approve plan =="
curl -sf -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"digest\":\"$DIGEST\",\"actor\":\"owner\"}" \
  "$BASE/v1/epics/$EPIC_ID/approve" | tee /tmp/seos-approved.json
echo

WS_A=$(node -e "const j=JSON.parse(require('fs').readFileSync('/tmp/seos-approved.json','utf8')); process.stdout.write(j.epic.workstreams.find(w=>w.key==='A').id)")

echo "== claim A =="
curl -sf -H "$AUTH" -H 'content-type: application/json' \
  -d '{"holder":"smoke"}' \
  "$BASE/v1/workstreams/$WS_A/claim" | tee /tmp/seos-claim.json
echo

echo "== merge A (release locks) =="
curl -sf -H "$AUTH" -H 'content-type: application/json' \
  -d '{"actor":"smoke"}' \
  "$BASE/v1/workstreams/$WS_A/merged" | tee /tmp/seos-merged.json
echo

echo "SMOKE OK epic=$EPIC_ID workstreamA=$WS_A"
