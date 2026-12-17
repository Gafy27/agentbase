#!/bin/sh
# Removes the agentbase program, command and service for the current user. The data directory (~/.agentbase: the token,
# the sealing key, the database, saved logins) stays unless you pass --purge.
set -eu

PREFIX="${AGENTBASE_PREFIX:-$HOME/.local/share/agentbase}"
DATA="${AGENTBASE_HOME:-$HOME/.agentbase}"
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/agentbase.service"
LINK="$HOME/.local/bin/agentbase"

if command -v systemctl >/dev/null 2>&1; then
  systemctl --user disable --now agentbase.service 2>/dev/null || true
fi
rm -f "$UNIT"
command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload 2>/dev/null || true

# Remove the command only when it points at this install.
if [ -L "$LINK" ] && [ "$(readlink "$LINK")" = "$PREFIX/bin/agentbase" ]; then rm -f "$LINK"; fi
rm -rf "$PREFIX"
echo "agentbase program and service removed"

if [ "${1:-}" = "--purge" ]; then
  rm -rf "$DATA"
  echo "data directory $DATA removed (token, sealing key, database, saved logins)"
else
  echo "data directory kept: $DATA (run with --purge to delete it)"
fi
