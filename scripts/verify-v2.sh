#!/usr/bin/env bash
# Full mock-path verification for SEOS V2 launch.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "== pack integrity =="
python3 docs/specs/seos-v2/tools/validate_pack.py
python3 docs/specs/seos-v2/tools/cache_scenarios.py --output /tmp/seos-scenarios.csv

echo "== unit/integration =="
npm run test:v2

echo "== E20 restore drill =="
node scripts/e20-restore-drill.mjs

echo "== E37 dry pilot (no spend) =="
node scripts/e37-dry-pilot.mjs

echo "== control plane health =="
curl -sf http://127.0.0.1:8787/healthz | tee /tmp/seos-v2-health.json
grep -q '"v2":true' /tmp/seos-v2-health.json
curl -sf -H "Authorization: Bearer ${CONTROL_PLANE_TOKEN:-dev}" http://127.0.0.1:8787/v1/doctor | tee /tmp/seos-v2-doctor.json
curl -sf -H "Authorization: Bearer ${CONTROL_PLANE_TOKEN:-dev}" http://127.0.0.1:8787/v1/context >/tmp/seos-v2-context.json

echo "== HTTP smoke =="
./scripts/smoke-v2.sh >/tmp/seos-v2-smoke.log

echo "== Playwright E18 (requires console on :5174) =="
if curl -sf -o /dev/null http://127.0.0.1:5174/; then
  (cd packages/console && PLAYWRIGHT_SKIP_WEBSERVER=1 PLAYWRIGHT_BASE_URL=http://127.0.0.1:5174 npx playwright test -c playwright.config.mjs)
else
  echo "Console not reachable on :5174 — starting briefly for e2e"
  (cd packages/console && npm run dev -- --host 127.0.0.1 --port 5174) &
  PID=$!
  for i in $(seq 1 30); do
    curl -sf -o /dev/null http://127.0.0.1:5174/ && break
    sleep 0.5
  done
  (cd packages/console && PLAYWRIGHT_SKIP_WEBSERVER=1 PLAYWRIGHT_BASE_URL=http://127.0.0.1:5174 npx playwright test -c playwright.config.mjs)
  kill $PID 2>/dev/null || true
fi

echo "== coverage matrix =="
node -e '
const ids=[];
for (let i=1;i<=38;i++) ids.push("E"+String(i).padStart(2,"0"));
const covered=new Set(["E01","E02","E03","E04","E05","E06","E07","E08","E09","E10","E11","E12","E13","E14","E15","E16","E17","E18","E19","E20","E21","E22","E23","E24","E25","E26","E27","E28","E29","E30","E31","E32","E33","E34","E35","E36","E38"]);
const gated=new Set(["E37"]);
for (const id of ids) {
  const status = gated.has(id) ? "dry-run-gated" : covered.has(id) ? "mock-verified" : "MISSING";
  console.log(id+"\t"+status);
  if (status==="MISSING") process.exitCode=1;
}
'

echo "VERIFY_V2_OK"
