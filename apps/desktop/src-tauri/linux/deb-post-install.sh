#!/bin/sh
# Runs as root after the files are in place. Brings the user's server up to this build: install.sh copies the server, picks a
# port, and restarts the API. It runs as the user who ran apt, in their own systemd user session. Never fails the install.
U="${SUDO_USER:-}"
if [ -z "$U" ] || [ "$U" = root ]; then
  echo "agentbase: no user to install the server for; open the app once to set it up" >&2
  exit 0
fi
UID_NUM=$(id -u "$U") || exit 0
INSTALLER="/usr/lib/agentbase Desktop/agentbase/install.sh"
[ -f "$INSTALLER" ] || exit 0
runuser -u "$U" -- env XDG_RUNTIME_DIR="/run/user/$UID_NUM" sh "$INSTALLER" \
  || echo "agentbase: the server could not be restarted for $U (no login session?); open the app to finish" >&2
exit 0
