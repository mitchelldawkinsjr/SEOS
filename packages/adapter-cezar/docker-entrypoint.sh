#!/bin/sh
set -eu
# Auth mounts are at /claude-home and /codex-home; CLIs expect them under $HOME.
if [ -d /claude-home ] && [ ! -e "${HOME}/.claude" ]; then
  ln -sfn /claude-home "${HOME}/.claude"
fi
if [ -d /codex-home ] && [ ! -e "${HOME}/.codex" ]; then
  ln -sfn /codex-home "${HOME}/.codex"
fi
exec "$@"
