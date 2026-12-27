#!/usr/bin/env bash
# The only command the GitHub deploy key can start on the VPS. Install and use: docs/DEPLOY-GITHUB.md.
#   status                  report only
#   deploy <sha> <minutes>  put a commit from main live, waiting up to <minutes> for running work to finish
#   rollback <minutes>      put the version that ran before back
# What it prints goes to a public Actions log: say() lines hold no settings, container logs or build output.
# Those stay on the server in $STATE_DIR/logs.
set -euo pipefail
umask 077

APP_DIR="${SEOS_DEPLOY_APP_DIR:-/opt/apps/seos-v2}"
STATE_DIR="${SEOS_DEPLOY_STATE_DIR:-/var/lib/seos-deploy}"
REPO_URL="${SEOS_DEPLOY_REPO_URL:-https://github.com/mitchelldawkinsjr/SEOS.git}"
BRANCH="${SEOS_DEPLOY_BRANCH:-main}"
MCP_UNITS="${SEOS_DEPLOY_MCP_UNITS-seos-mcp-public seos-mcp}"
KEEP="${SEOS_DEPLOY_KEEP:-5}"
POLL_S="${SEOS_DEPLOY_POLL_S:-10}"
HEALTH_S="${SEOS_DEPLOY_HEALTH_S:-150}"
SETTLE_S="${SEOS_DEPLOY_SETTLE_S:-20}"
MIN_FREE_KB="${SEOS_DEPLOY_MIN_FREE_KB:-5242880}"

COMPOSE_FILE=docker-compose.v2.yml
SERVICES=(control-plane console)
CODE=(package.json "$COMPOSE_FILE" packages docs scripts)
SRC="$STATE_DIR/src.git"
STAGE="$STATE_DIR/stage"

container() { echo "seos-v2-$1"; }
say() { printf '%s  %s\n' "$(date -u +%H:%M:%S)" "$*" >>"${PROGRESS:-/dev/stdout}"; }
fail() { say "STOPPED: $*"; exit 1; }

# --- What is live -----------------------------------------------------------------------------------

# Recorded with the image it belongs to, so a deploy made by hand reads as unknown instead of as the wrong commit.
live_sha() {
  local sha image
  if read -r sha image 2>/dev/null <"$STATE_DIR/live" && [ "$image" = "$(image_id control-plane)" ]; then echo "$sha"; else echo unknown; fi
}
record_live() { echo "$1 $(image_id control-plane)" >"$STATE_DIR/live"; }
health() { docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$(container "$1")" 2>/dev/null || echo missing; }
image_id() { docker inspect -f '{{.Image}}' "$(container "$1")"; }

# Runs Node in a container of its own on the data volume, so it also works while the control plane is down.
find_data() {
  DATA="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{or .Name .Source}}{{end}}{{end}}' "$(container control-plane)")"
  DATA_IMAGE="$(image_id control-plane)"
  [ -n "$DATA" ]
}
db_node() { docker run --rm --network none -v "$DATA:/data" --entrypoint node "$DATA_IMAGE" -e "const D=require('better-sqlite3');$1" "${@:2}"; }
open_db="const db=new D('/data/seos-v2.sqlite',{fileMustExist:true});db.pragma('busy_timeout=5000');"
running_work() { db_node "$open_db console.log(db.prepare(\"SELECT COUNT(*) n FROM remote_launches WHERE state='claimed'\").get().n)"; }
schema_version() { db_node "$open_db console.log(db.prepare(\"SELECT value v FROM meta WHERE key='schema_version'\").get().v)"; }
workers_seen() {
  db_node "$open_db console.log(db.prepare('SELECT COUNT(*) n FROM worker_heartbeats WHERE last_seen_at > ?').get(process.argv[1]).n)" "$1"
}

status() {
  local s
  find_data || fail "SEOS is not installed on this server"
  say "Live commit: $(live_sha)"
  for s in "${SERVICES[@]}"; do say "$s: $(health "$s")"; done
  say "Runs in progress: $(running_work 2>/dev/null || echo 'could not read')"
  say "Free disk: $(($(free_kb) / 1048576)) GB"
  say "Backups kept: $(backups | wc -l)"
}

# --- Before the switch: nothing here changes the running SEOS ------------------------------------------

free_kb() { df -Pk "$(docker info -f '{{.DockerRootDir}}')" | awk 'NR==2{print $4}'; }

preflight() {
  local tool
  for tool in docker git rsync curl flock; do command -v "$tool" >/dev/null || fail "$tool is not installed on the server"; done
  docker compose version >/dev/null || fail "docker compose is not available on the server"
  [ -s "$APP_DIR/.env" ] || fail "the SEOS settings file on the server is missing or empty"
  find_data || fail "SEOS is not installed on this server"
  [ "$(free_kb)" -ge "$MIN_FREE_KB" ] || fail "less than $((MIN_FREE_KB / 1048576)) GB of disk is free on the server"
}

compose_settings() { grep -oE '\$\{[A-Z][A-Z0-9_]*' "$1" | tr -d '${' | sort -u; }

fetch_release() {
  local sha=$1 live name
  [ -d "$SRC" ] || git init -q --bare "$SRC"
  git -C "$SRC" fetch -q --no-tags "$REPO_URL" "+refs/heads/$BRANCH:refs/heads/$BRANCH" || fail "could not fetch SEOS from GitHub"
  git -C "$SRC" merge-base --is-ancestor "$sha" "refs/heads/$BRANCH" || fail "that commit is not on $BRANCH"
  live="$(live_sha)"
  if [ "$live" != unknown ] && [ "$live" != "$sha" ] && git -C "$SRC" merge-base --is-ancestor "$sha" "$live"; then
    fail "that commit is older than the live one; use rollback to go back"
  fi
  rm -rf "${STAGE:?}"
  mkdir -p "$STAGE"
  git -C "$SRC" archive "$sha" "${CODE[@]}" | tar -x -C "$STAGE"

  for name in $(comm -13 <(compose_settings "$APP_DIR/$COMPOSE_FILE") <(compose_settings "$STAGE/$COMPOSE_FILE")); do
    grep -q "^$name=" "$APP_DIR/.env" || say "NOTE: this version adds the setting $name, which the server doesn't have, so its default applies"
  done
  for name in Dockerfile docker-entrypoint.sh; do
    cmp -s "$STAGE/packages/adapter-cezar/$name" "$APP_DIR/packages/adapter-cezar/$name" ||
      say "NOTE: Cezar's $name changed; this deploy leaves the Cezar container as it is"
  done
  cmp -s "$STAGE/scripts/vps/seos-deploy.sh" "$SELF" || say "NOTE: this version has a different deploy command than the one installed on the server"
}

# Built under its own project name, so the live images keep their tags until the switch.
build_release() {
  docker compose -p seos-v2-next --env-file "$APP_DIR/.env" -f "$STAGE/$COMPOSE_FILE" build "${SERVICES[@]}" ||
    fail "the build failed, and SEOS is unchanged"
}

still_wanted() { kill -0 "$FRONT_PID" 2>/dev/null || fail "the GitHub run was cancelled or lost its connection, and SEOS is unchanged"; }

wait_until_quiet() {
  local until=$((SECONDS + $1 * 60)) next=0 n
  if [ "$(health control-plane)" != healthy ]; then
    say "SEOS is not healthy now, so there is no running work to wait for"
    return
  fi
  while :; do
    still_wanted
    n="$(running_work)" || fail "could not read the work in progress, and SEOS is unchanged"
    if [ "$n" -eq 0 ]; then return; fi
    [ "$SECONDS" -lt "$until" ] || fail "$n run(s) still in progress after $1 minutes, and SEOS is unchanged"
    if [ "$SECONDS" -ge "$next" ]; then
      say "Waiting: $n run(s) in progress"
      next=$((SECONDS + 60))
    fi
    sleep "$POLL_S"
  done
}

# --- Backup, switch, way back ----------------------------------------------------------------------

backups() { find "$STATE_DIR/backups" -mindepth 2 -maxdepth 2 -name complete -printf '%h\n' 2>/dev/null | sort; }

take_backup() {
  local s
  STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
  BACKUP="$STATE_DIR/backups/$STAMP"
  mkdir -p "$BACKUP"
  live_sha >"$BACKUP/sha"
  schema_version >"$BACKUP/schema"
  cp -p "$APP_DIR/.env" "$BACKUP/env"
  tar -czf "$BACKUP/code.tgz" --exclude=node_modules --exclude=packages/control-plane/data -C "$APP_DIR" "${CODE[@]}"
  for s in "${SERVICES[@]}"; do docker tag "$(image_id "$s")" "seos-v2-$s:before-$STAMP"; done
  db_node "const fs=require('fs');fs.mkdirSync('/data/backups',{recursive:true});const f=process.argv[1];
    new D('/data/seos-v2.sqlite',{fileMustExist:true}).backup(f).then(()=>{const r=new D(f).pragma('quick_check',{simple:true});if(r!=='ok')throw new Error(r)})
    .catch(e=>{console.error(e);process.exit(1)})" "/data/backups/seos-v2.deploy-$STAMP.sqlite"
  touch "$BACKUP/complete"
}

sync_code() {
  local dir
  for dir in packages docs scripts; do
    rsync -a --delete --exclude node_modules --exclude /control-plane/data "$1/$dir/" "$APP_DIR/$dir/" || return 1
  done
  cp "$1/package.json" "$1/$COMPOSE_FILE" "$APP_DIR/"
}

start_version() {
  local unit
  (cd "$APP_DIR" && docker compose -f "$COMPOSE_FILE" up -d --no-deps --no-build "${SERVICES[@]}") || return 1
  for unit in $MCP_UNITS; do
    if systemctl cat "$unit" >/dev/null 2>&1; then systemctl restart "$unit" || return 1; fi
  done
}

answers() { # <service> <container port> <path>
  local at
  at="$(docker port "$(container "$1")" "$2" | head -n1)" && curl -fsS -m 10 -o /dev/null "http://${at/0.0.0.0/127.0.0.1}$3"
}

api_reads() {
  docker exec "$(container control-plane)" node -e "fetch('http://127.0.0.1:8787/v1/portfolio',{headers:{authorization:'Bearer '+process.env.CONTROL_PLANE_TOKEN},signal:AbortSignal.timeout(20000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
}

healthy_now() {
  local unit
  [ "$(health control-plane)" = healthy ] && answers control-plane 8787 /healthz && answers console 80 / && api_reads || return 1
  for unit in $MCP_UNITS; do
    if systemctl cat "$unit" >/dev/null 2>&1; then systemctl is-active --quiet "$unit" || return 1; fi
  done
}

verify() {
  local until=$((SECONDS + HEALTH_S))
  until healthy_now; do
    [ "$SECONDS" -lt "$until" ] || return 1
    sleep 3
  done
  sleep "$SETTLE_S"
  healthy_now && [ "$(docker inspect -f '{{.RestartCount}}' "$(container control-plane)")" = 0 ]
}

restore_db() { # <stamp>: the replaced database is kept beside it
  docker stop "$(container control-plane)" || true
  db_node "const fs=require('fs');const live='/data/seos-v2.sqlite';const s=process.argv[1];
    (async()=>{const db=new D(live,{fileMustExist:true});await db.backup('/data/backups/seos-v2.replaced-'+s+'.sqlite');db.close();
    fs.copyFileSync('/data/backups/seos-v2.deploy-'+s+'.sqlite',live+'.new');
    for(const x of ['-wal','-shm'])fs.rmSync(live+x,{force:true});fs.renameSync(live+'.new',live)})()
    .catch(e=>{console.error(e);process.exit(1)})" "$1"
}

put_back() { # <stamp>
  local s from="$STATE_DIR/backups/$1" old="$STATE_DIR/restore"
  for s in "${SERVICES[@]}"; do docker tag "seos-v2-$s:before-$1" "seos-v2-$s:latest" || return 1; done
  rm -rf "${old:?}"
  mkdir -p "$old" && tar -xzf "$from/code.tgz" -C "$old" && sync_code "$old" && start_version && record_live "$(cat "$from/sha")"
}

undo_switch() {
  local schema
  SWITCHING=0
  say "That version did not pass its checks. Putting the previous one back"
  schema="$(schema_version)" || schema=""
  if [ -z "$schema" ]; then
    say "Could not read the database, so it stays as it is"
  elif [ "$schema" != "$(cat "$BACKUP/schema")" ]; then
    say "The new version had changed the database's layout, so the backup from just before the switch goes back too"
    restore_db "$STAMP" || say "The database could not be put back"
  fi
  if put_back "$STAMP" && verify; then
    fail "the previous version is running again and healthy"
  fi
  fail "SEOS IS NOT HEALTHY after going back. It needs a person on the server; backup $STAMP holds the database, code and settings"
}

prune_backups() {
  local dir stamp s
  backups | head -n "-$KEEP" | while read -r dir; do
    stamp="$(basename "$dir")"
    [[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || continue
    for s in "${SERVICES[@]}"; do docker rmi "seos-v2-$s:before-$stamp" || true; done
    db_node "require('fs').rmSync('/data/backups/seos-v2.deploy-'+process.argv[1]+'.sqlite',{force:true})" "$stamp" || true
    rm -rf "${STATE_DIR:?}/backups/${stamp:?}"
  done
}

wait_for_workers() { # <how many were connected before> <since>
  local until=$((SECONDS + 90)) n=0
  while [ "$SECONDS" -lt "$until" ]; do
    n="$(workers_seen "$2" || echo 0)"
    [ "$n" -lt "$1" ] || break
    sleep 5
  done
  say "Workers back: $n of $1"
}

# --- The two jobs that change something ------------------------------------------------------------

iso() { date -u -d "$1" +%Y-%m-%dT%H:%M:%S.000Z; }

switch_to() { # <what to call it> <command that puts the files and images in place> [args]
  local name=$1 workers since
  shift
  workers="$(workers_seen "$(iso '2 minutes ago')" || echo 0)"
  still_wanted
  say "Switching to $name. SEOS is down for a moment"
  SWITCHING=1
  since="$(iso now)"
  if ! { "$@" && verify; }; then undo_switch; fi
  SWITCHING=0
  say "$name is live and healthy"
  wait_for_workers "$workers" "$since"
}

place_new_version() {
  local s
  for s in "${SERVICES[@]}"; do docker tag "seos-v2-next-$s:latest" "seos-v2-$s:latest" || return 1; done
  sync_code "$STAGE" && start_version
}

deploy() { # <sha> <minutes>
  preflight
  if [ "$(live_sha)" = "$1" ] && healthy_now; then
    say "${1:0:7} is already live and healthy, so there is nothing to do"
    return
  fi
  say "Live now: $(live_sha | cut -c1-7). Fetching ${1:0:7} from GitHub"
  fetch_release "$1"
  say "Building"
  build_release
  wait_until_quiet "$2"
  say "Backing up the database, code, settings and images"
  take_backup || fail "the backup failed, and SEOS is unchanged"
  wait_until_quiet "$2"
  switch_to "${1:0:7}" place_new_version
  record_live "$1"
  prune_backups
}

rollback() { # <minutes>
  local target
  preflight
  target="$(backups | tail -n1)"
  [ -n "$target" ] || fail "there is no earlier version to go back to"
  target="$(basename "$target")"
  [ "$(schema_version)" = "$(cat "$STATE_DIR/backups/$target/schema")" ] ||
    fail "the database's layout has changed since then, so going back would lose newer data. That needs a person on the server"
  wait_until_quiet "$1"
  say "Backing up the database, code, settings and images"
  take_backup || fail "the backup failed, and SEOS is unchanged"
  switch_to "the version from $target" put_back "$target"
}

# --- Entry -----------------------------------------------------------------------------------------

SELF="$(readlink -f "$0")"

if [ "${1:-}" = --worker ]; then
  shift
  # Output of every command below goes to the log on the server; only say() reaches GitHub.
  PROGRESS=$1 EXIT_FILE=$2 FRONT_PID=$3 SWITCHING=0
  shift 3
  finish() {
    local code=$?
    trap - EXIT
    if [ "$SWITCHING" = 1 ]; then
      (undo_switch) || true
      code=1
    elif [ "$code" -ne 0 ] && ! tail -n1 "$PROGRESS" | grep -q 'STOPPED:'; then
      say "STOPPED: a step failed before the switch, and SEOS is unchanged. The server's log has the details"
    fi
    echo "$code" >"$EXIT_FILE"
  }
  trap finish EXIT
  exec 9>"$STATE_DIR/lock"
  flock -n 9 || fail "another deploy is running"
  "$@"
  exit 0
fi

read -r action first second extra <<<"${SSH_ORIGINAL_COMMAND-$*}" || true
usage() { echo "use: status | deploy <40-character commit> <minutes 0-120> | rollback <minutes 0-120>"; exit 2; }
minutes_ok() { [[ "$1" =~ ^[0-9]{1,3}$ ]] && [ "$1" -le 120 ]; }
[ -z "${extra:-}" ] || usage
case "${action:-}" in
  status) [ -z "${first:-}" ] || usage; status 2>/dev/null; exit 0 ;;
  deploy) [[ "${first:-}" =~ ^[0-9a-f]{40}$ ]] && minutes_ok "${second:-}" || usage; job=(deploy "$first" "$second") ;;
  rollback) [ -z "${second:-}" ] && minutes_ok "${first:-}" || usage; job=(rollback "$first") ;;
  *) usage ;;
esac

# The job runs apart from this connection: a dropped line can't leave a switch half done.
mkdir -p "$STATE_DIR/logs" "$STATE_DIR/backups"
run="$STATE_DIR/logs/$(date -u +%Y%m%dT%H%M%SZ)-$$"
: >"$run.progress"
unset SSH_ORIGINAL_COMMAND
setsid "$SELF" --worker "$run.progress" "$run.exit" "$$" "${job[@]}" >"$run.log" 2>&1 </dev/null &
tail -n +1 -f -s 1 --pid=$! "$run.progress" || true
[ -s "$run.exit" ] || { echo "The connection ended before the deploy did."; exit 1; }
exit "$(cat "$run.exit")"
