#!/usr/bin/env bash
# Rehearses scripts/vps/seos-deploy.sh against real Docker on a throwaway copy: a small stand-in for SEOS that uses
# the real database code and migrations. Needs docker, git, rsync, curl. Never run it on the server that runs SEOS.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/../.." && pwd)"
if docker inspect seos-v2-control-plane >/dev/null 2>&1; then echo "SEOS is on this machine; refusing to run"; exit 1; fi

W="$(mktemp -d)"
export SEOS_DEPLOY_APP_DIR="$W/app" SEOS_DEPLOY_STATE_DIR="$W/state" SEOS_DEPLOY_REPO_URL="$W/repo" \
  SEOS_DEPLOY_POLL_S=1 SEOS_DEPLOY_HEALTH_S=12 SEOS_DEPLOY_SETTLE_S=1 SEOS_DEPLOY_MIN_FREE_KB=1 SEOS_DEPLOY_KEEP=2
export PATH="$W/bin:$PATH"
cleanup() {
  docker compose -p seos-v2 -f "$W/repo/docker-compose.v2.yml" down -v >/dev/null 2>&1 || true
  docker images 'seos-v2-*' --format '{{.Repository}}:{{.Tag}}' | xargs -r docker rmi >/dev/null 2>&1 || true
  if [ "${KEEP_REHEARSAL:-0}" = 1 ]; then echo "kept: $W"; else rm -rf "${W:?}"; fi
}
trap cleanup EXIT

mkdir -p "$W/bin" "$W/repo/scripts/vps" "$W/repo/docs" "$W/repo/packages/adapter-cezar" "$W/repo/packages/control-plane/src" "$W/repo/packages/console"
cat >"$W/bin/systemctl" <<'S'
#!/usr/bin/env bash
echo "$*" >>"$(dirname "$0")/systemctl.log"
S
chmod +x "$W/bin/systemctl"
cd "$W/repo"
cp "$HERE/scripts/vps/seos-deploy.sh" scripts/vps/
cp -r "$HERE/packages/control-plane/migrations" packages/control-plane/
mkdir -p packages/control-plane/src/v2 && cp "$HERE/packages/control-plane/src/v2/db.mjs" packages/control-plane/src/v2/
echo stand-in >docs/README.md
echo '{"name":"stand-in","private":true}' >package.json
touch packages/adapter-cezar/Dockerfile packages/adapter-cezar/docker-entrypoint.sh
cat >packages/control-plane/src/server.mjs <<'S'
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { openV2Db } from "./v2/db.mjs";
const db = openV2Db("/data/seos-v2.sqlite");
const version = readFileSync(new URL("./VERSION", import.meta.url), "utf8").trim();
createServer((req, res) => {
  const known = req.headers.authorization === `Bearer ${process.env.CONTROL_PLANE_TOKEN}`;
  const broken = version.startsWith("broken");
  const status = req.url === "/healthz" ? 200 : !known ? 401 : broken ? 500 : 200;
  res.writeHead(status);
  res.end(JSON.stringify({ version, epics: db.prepare("SELECT COUNT(*) n FROM epics").get().n }));
}).listen(8787);
process.on("SIGTERM", () => process.exit(0));
S
echo v1 >packages/control-plane/src/VERSION
echo '{"type":"module"}' >packages/control-plane/package.json
cat >packages/control-plane/Dockerfile.v2 <<'S'
FROM seos-rehearsal-base
COPY packages/control-plane /app/packages/control-plane
WORKDIR /app/packages/control-plane
CMD ["node", "src/server.mjs"]
S
printf 'FROM nginx:1.27-alpine\nCOPY packages/console/index.html /usr/share/nginx/html/index.html\n' >packages/console/Dockerfile
echo console-v1 >packages/console/index.html
cat >docker-compose.v2.yml <<'S'
name: seos-v2
services:
  control-plane:
    build: { context: ., dockerfile: packages/control-plane/Dockerfile.v2 }
    container_name: seos-v2-control-plane
    restart: unless-stopped
    ports: ["127.0.0.1:18788:8787"]
    environment: { CONTROL_PLANE_TOKEN: "${CONTROL_PLANE_TOKEN:-dev}" }
    volumes: ["seos-v2-data:/data"]
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 1s
      timeout: 5s
      retries: 5
  console:
    build: { context: ., dockerfile: packages/console/Dockerfile }
    container_name: seos-v2-console
    ports: ["127.0.0.1:18042:80"]
volumes:
  seos-v2-data:
S

docker image inspect seos-rehearsal-base >/dev/null 2>&1 || docker build -q -t seos-rehearsal-base - >/dev/null <<'S'
FROM node:22-bookworm-slim
WORKDIR /app
RUN npm install --no-audit --no-fund better-sqlite3@11
S

git init -q -b main . && git config user.email rehearsal@example.com && git config user.name rehearsal
commit() { git add -A && git commit -qm "$1" && git rev-parse HEAD; }
FIRST="$(commit v1)"
mkdir -p "$SEOS_DEPLOY_APP_DIR"
cp -r package.json docker-compose.v2.yml packages docs scripts "$SEOS_DEPLOY_APP_DIR/"
echo "CONTROL_PLANE_TOKEN=rehearsal-secret" >"$SEOS_DEPLOY_APP_DIR/.env"
(cd "$SEOS_DEPLOY_APP_DIR" && docker compose -f docker-compose.v2.yml up -d --build) >/dev/null 2>&1

OUT="$W/out"
cmd() { echo "--- $*"; CODE=0; SSH_ORIGINAL_COMMAND="$*" "$HERE/scripts/vps/seos-deploy.sh" >"$OUT" 2>&1 || CODE=$?; sed 's/^/    /' "$OUT"; }
sql() { docker exec seos-v2-control-plane node -e "const D=require('better-sqlite3');const d=new D('/data/seos-v2.sqlite');console.log(d.prepare(process.argv[1])[process.argv[2]]()?.n)" "$1" "$2"; }
serving() { curl -fsS -H 'authorization: Bearer rehearsal-secret' http://127.0.0.1:18788/v1/portfolio | grep -o '"version":"[^"]*"' | cut -d'"' -f4; }
FAILED=0
check() { if [ "$2" = "$3" ]; then echo "ok    $1"; else echo "WRONG $1: expected '$2', got '$3'"; FAILED=1; fi; }
said() { if grep -q "$2" "$OUT"; then echo "ok    $1"; else echo "WRONG $1"; FAILED=1; fi; }
for _ in $(seq 30); do [ "$(docker inspect -f '{{.State.Health.Status}}' seos-v2-control-plane)" = healthy ] && break; sleep 1; done

cmd "deploy main 5"; check "a name instead of a commit is refused" 2 "$CODE"
cmd "deploy $FIRST 5; id"; check "extra words are refused" 2 "$CODE"
cmd 'status $(id)'; check "status takes nothing else" 2 "$CODE"
cmd "status"; check "status works" 0 "$CODE"; said "a hand-made install reads as unknown" "Live commit: unknown"

git checkout -q -b side && echo side >docs/side.md && SIDE="$(commit side)" && git checkout -q main
cmd "deploy $SIDE 0"; check "a commit that isn't on main is refused" 1 "$CODE"; said "and says so" "not on main"

echo v2 >packages/control-plane/src/VERSION; SECOND="$(commit v2)"
docker exec seos-v2-control-plane node -e "const D=require('better-sqlite3');const d=new D('/data/seos-v2.sqlite');d.pragma('foreign_keys=OFF');d.prepare(\"INSERT INTO remote_launches(id,workstream_id,epic_id,correlation_id,state,intent_json,created_at,updated_at) VALUES('r','w','e','c','claimed','{}','t','t')\").run()"
BEFORE="$(docker inspect -f '{{.Id}}' seos-v2-control-plane)"
cmd "deploy $SECOND 0"; check "running work holds the switch" 1 "$CODE"; check "SEOS was not touched" "$BEFORE" "$(docker inspect -f '{{.Id}}' seos-v2-control-plane)"
check "the code on the server was not touched" v1 "$(cat "$SEOS_DEPLOY_APP_DIR/packages/control-plane/src/VERSION")"

echo "--- deploy, with its connection cut while it waits"
SSH_ORIGINAL_COMMAND="deploy $SECOND 5" "$HERE/scripts/vps/seos-deploy.sh" >"$OUT" 2>&1 & FRONT=$!
for _ in $(seq 60); do grep -q Waiting "$OUT" && break; sleep 1; done
kill -9 "$FRONT"; sleep 5
said "it was waiting" Waiting
LAST="$(find "$W/state/logs" -name '*.progress' | sort | tail -n1)"
check "a cancelled run stops before the switch" 1 "$(grep -c 'cancelled or lost' "$LAST")"

sql "UPDATE remote_launches SET state='done'" run >/dev/null
cmd "deploy $SECOND 1"; check "the deploy works" 0 "$CODE"; check "the new version answers" v2 "$(serving)"
check "the settings file is unchanged" "CONTROL_PLANE_TOKEN=rehearsal-secret" "$(cat "$SEOS_DEPLOY_APP_DIR/.env")"
check "the MCP services can read the new code" r "$(stat -c %A "$SEOS_DEPLOY_APP_DIR/packages/control-plane/src/VERSION" | cut -c8)"
check "both MCP services restarted" 2 "$(grep -c '^restart' "$W/bin/systemctl.log")"
check "no secret in what GitHub sees" 0 "$(grep -c rehearsal-secret "$OUT" || true)"
cmd "deploy $SECOND 1"; said "the same commit again does nothing" "nothing to do"
cmd "deploy $FIRST 1"; said "an older commit points to rollback" "use rollback"

cmd "rollback 1"; check "rollback works" 0 "$CODE"; check "the earlier version answers" v1 "$(serving)"
cmd "deploy $SECOND 1"; check "and forward again" v2 "$(serving)"
check "only the newest backups are kept" 2 "$(find "$W/state/backups" -name complete | wc -l | tr -d ' ')"
check "with their images" 2 "$(docker images -q 'seos-v2-control-plane:before-*' --format '{{.Tag}}' | wc -l | tr -d ' ')"

echo broken >packages/control-plane/src/VERSION
echo "CREATE TABLE rehearsal(id TEXT);" >packages/control-plane/migrations/999_rehearsal.sql; BAD="$(commit broken)"
cmd "deploy $BAD 1"; check "a bad version fails the run" 1 "$CODE"; check "the previous version is back" v2 "$(serving)"
check "with the database from before" 0 "$(sql "SELECT COUNT(*) n FROM sqlite_master WHERE name='rehearsal'" get)"
check "which is sound" 1 "$(sql "SELECT COUNT(*) n FROM pragma_integrity_check WHERE integrity_check='ok'" get)"
check "and with its code" v2 "$(cat "$SEOS_DEPLOY_APP_DIR/packages/control-plane/src/VERSION")"
check "the live commit is right" "$SECOND" "$(cut -d' ' -f1 "$W/state/live")"

echo 'process.exit(1)' >packages/control-plane/src/server.mjs; rm packages/control-plane/migrations/999_rehearsal.sql; CRASH="$(commit crash)"
cmd "deploy $CRASH 1"; check "a version that won't start fails the run" 1 "$CODE"; check "the previous version is back again" v2 "$(serving)"
echo 'FROM nowhere.invalid/x' >packages/console/Dockerfile; NOBUILD="$(commit nobuild)"
cmd "deploy $NOBUILD 1"; check "a failed build changes nothing" 1 "$CODE"; check "SEOS still answers" v2 "$(serving)"

if [ "$FAILED" = 0 ]; then echo "All checks passed"; else echo "Some checks failed"; fi
exit "$FAILED"
