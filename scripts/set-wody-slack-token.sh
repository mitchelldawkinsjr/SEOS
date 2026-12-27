#!/usr/bin/env bash
# Puts Wody's Slack bot token on the SEOS server. Run it on the server, as root:
#   bash /opt/apps/seos-v2/scripts/set-wody-slack-token.sh <channel-id>[,<channel-id>...]
# It asks for the token (typing stays hidden), checks it with Slack, saves it in the MCP server's
# settings file and restarts that service. The token is never printed or passed on a command line,
# and nothing is posted to Slack. Any failure before the save leaves the settings as they were.
set -euo pipefail

ENV_FILE="${SEOS_MCP_ENV_FILE:-/etc/seos-mcp-public.env}"
UNIT="${SEOS_MCP_UNIT:-seos-mcp-public}"
CHANNELS="${1:-}"

if ! [[ "$CHANNELS" =~ ^[CG][A-Z0-9]{6,}(,[CG][A-Z0-9]{6,})*$ ]]; then
  echo "Give the Slack channel id Wody may post in, for example: $0 C0123456789" >&2
  exit 2
fi
if ! [ -s "$ENV_FILE" ] || ! [ -w "$ENV_FILE" ]; then
  echo "Can't write $ENV_FILE. Run this on the SEOS server as root." >&2
  exit 2
fi

printf "Paste Wody's bot token (starts with xoxb-), then press Return: " >&2
IFS= read -rs TOKEN || true
echo >&2
TOKEN="${TOKEN//[[:space:]]/}"
if ! [[ "$TOKEN" =~ ^xoxb-[A-Za-z0-9-]+$ ]]; then
  echo "That isn't a bot token. Copy the Bot User OAuth Token, which starts with xoxb-. Nothing changed." >&2
  exit 1
fi

# printf is a shell builtin, so the token stays out of the process list.
REPLY_JSON="$(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl -sS --max-time 20 -X POST -K - https://slack.com/api/auth.test)"
field() { sed -n "s/.*\"$1\":\"\\([^\"]*\\)\".*/\\1/p" <<<"$REPLY_JSON"; }
if ! grep -q '"ok":true' <<<"$REPLY_JSON"; then
  echo "Slack refused the token ($(field error)). Nothing changed." >&2
  exit 1
fi

umask 077
NEXT="$(mktemp "${ENV_FILE}.XXXXXX")"
trap 'rm -f "$NEXT"' EXIT
awk '!/^SEOS_MCP_SLACK_(TOKEN|CHANNELS)=/' "$ENV_FILE" >"$NEXT"
printf 'SEOS_MCP_SLACK_TOKEN=%s\nSEOS_MCP_SLACK_CHANNELS=%s\n' "$TOKEN" "$CHANNELS" >>"$NEXT"
mv "$NEXT" "$ENV_FILE"

systemctl restart "$UNIT"
sleep 2
if ! systemctl is-active --quiet "$UNIT"; then
  echo "Saved, but $UNIT did not start. See: journalctl -u $UNIT -n 20" >&2
  exit 1
fi
echo "Done. SEOS can now post in Slack as $(field user) in $(field team)."
