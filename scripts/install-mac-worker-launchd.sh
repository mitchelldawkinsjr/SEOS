#!/usr/bin/env bash
# Run V2 mac-workers under launchd: one LaunchAgent per slot, restarted on crash and at login.
# launchd sends SIGTERM on stop, so the worker releases its claim (graceful shutdown).
#
#   SEOS_WORKER_SLOTS=2 bash scripts/install-mac-worker-launchd.sh   # install / reinstall
#   bash scripts/install-mac-worker-launchd.sh --uninstall
#
# Settings live in ~/.seos/worker.env (mode 600), created from your current
# CONTROL_PLANE_URL / CONTROL_PLANE_TOKEN / SEOS_WORKER_REPOS / SEOS_WORKER_REPO_ROOT if missing.
# Logs: ~/.seos/logs/worker-<n>.log
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SLOTS="${SEOS_WORKER_SLOTS:-1}"
ENV_FILE="${SEOS_WORKER_ENV_FILE:-$HOME/.seos/worker.env}"
AGENTS="${SEOS_LAUNCHD_DIR:-$HOME/Library/LaunchAgents}"
LOGS="${HOME}/.seos/logs"
PREFIX="com.seos.mac-worker"
DOMAIN="gui/$(id -u)"
LOAD="${SEOS_LAUNCHD_LOAD:-1}" # 0 = write plists only (tests)
BASE_ID="${SEOS_WORKER_ID:-mac-$(hostname -s 2>/dev/null || echo local)}"

xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

remove_all() {
  for p in "${AGENTS}/${PREFIX}".*.plist; do
    [ -e "$p" ] || continue
    if [ "$LOAD" = 1 ]; then launchctl bootout "$DOMAIN" "$p" 2>/dev/null || true; fi
    rm -f "$p"
  done
}

if [ "${1:-}" = "--uninstall" ]; then
  remove_all
  echo "Removed ${PREFIX}.* LaunchAgents"
  exit 0
fi

if [ ! -f "$ENV_FILE" ]; then
  : "${CONTROL_PLANE_URL:?Set CONTROL_PLANE_URL (or create ${ENV_FILE})}"
  : "${CONTROL_PLANE_TOKEN:?Set CONTROL_PLANE_TOKEN (or create ${ENV_FILE})}"
  mkdir -p "$(dirname "$ENV_FILE")"
  (
    umask 077
    {
      printf 'CONTROL_PLANE_URL=%q\n' "$CONTROL_PLANE_URL"
      printf 'CONTROL_PLANE_TOKEN=%q\n' "$CONTROL_PLANE_TOKEN"
      [ -n "${SEOS_WORKER_REPOS:-}" ] && printf 'SEOS_WORKER_REPOS=%q\n' "$SEOS_WORKER_REPOS"
      [ -n "${SEOS_WORKER_REPO_ROOT:-}" ] && printf 'SEOS_WORKER_REPO_ROOT=%q\n' "$SEOS_WORKER_REPO_ROOT"
      true
    } >"$ENV_FILE"
  )
  echo "Wrote ${ENV_FILE}"
fi

mkdir -p "$AGENTS" "$LOGS"
remove_all

for i in $(seq 1 "$SLOTS"); do
  label="${PREFIX}.${i}"
  plist="${AGENTS}/${label}.plist"
  cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$(xml "${ROOT}/scripts/start-mac-worker-v2.sh")</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml "$ROOT")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$(xml "$PATH")</string>
    <key>HOME</key><string>$(xml "$HOME")</string>
    <key>SEOS_WORKER_ENV_FILE</key><string>$(xml "$ENV_FILE")</string>
    <key>SEOS_WORKER_ID</key><string>$(xml "${BASE_ID}-${i}")</string>
    <key>SEOS_WORKER_SLOT</key><string>${i}</string>
    <key>SEOS_WORKER_SLOTS</key><string>1</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>ExitTimeOut</key><integer>30</integer>
  <key>StandardOutPath</key><string>$(xml "${LOGS}/worker-${i}.log")</string>
  <key>StandardErrorPath</key><string>$(xml "${LOGS}/worker-${i}.log")</string>
</dict>
</plist>
PLIST
  plutil -lint "$plist" >/dev/null
  if [ "$LOAD" = 1 ]; then launchctl bootstrap "$DOMAIN" "$plist"; fi
  echo "Installed ${label} (${BASE_ID}-${i})"
done
