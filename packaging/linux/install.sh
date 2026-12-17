#!/bin/sh
# Installs agentbase for the current user. No root: the program goes to ~/.local/share/agentbase, the command to ~/.local/bin,
# and a systemd user service starts the server at login and restarts it when it stops unexpectedly.
# Run it again to upgrade. The data directory (~/.agentbase) is never touched.
set -eu

SRC=$(cd "$(dirname "$0")" && pwd)
PREFIX="${AGENTBASE_PREFIX:-$HOME/.local/share/agentbase}"
BIN_DIR="$HOME/.local/bin"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

[ "$(uname -s)" = Linux ] || { echo "this package is for Linux" >&2; exit 1; }
[ "$(uname -m)" = x86_64 ] || { echo "this package is for x86_64, not $(uname -m)" >&2; exit 1; }
command -v systemctl >/dev/null 2>&1 || { echo "systemd is required (systemctl not found)" >&2; exit 1; }
systemctl --user show-environment >/dev/null 2>&1 || { echo "no systemd user session: log in to a desktop session, or run systemd --user" >&2; exit 1; }

# Stop the running server before its files are replaced, then start it again on the new version.
systemctl --user stop agentbase.service 2>/dev/null || true

# Copy into a new directory and swap it in, so a failed copy never leaves a half-written program.
rm -rf "$PREFIX.new"
mkdir -p "$(dirname "$PREFIX")"
cp -R "$SRC" "$PREFIX.new"
rm -f "$PREFIX.new/install.sh" "$PREFIX.new/agentbase.service.in"
rm -rf "$PREFIX"
mv "$PREFIX.new" "$PREFIX"

mkdir -p "$BIN_DIR" "$UNIT_DIR"
ln -sfn "$PREFIX/bin/agentbase" "$BIN_DIR/agentbase"
sed "s|@PREFIX@|$PREFIX|g" "$SRC/agentbase.service.in" > "$UNIT_DIR/agentbase.service"

systemctl --user daemon-reload
systemctl --user enable agentbase.service >/dev/null
systemctl --user restart agentbase.service

VERSION=$("$PREFIX/bin/agentbase" --version)
echo "agentbase $VERSION installed in $PREFIX"
echo "command: $BIN_DIR/agentbase (add $BIN_DIR to PATH if it is not there)"
echo "server:  systemctl --user status agentbase   (starts at login; listens on 127.0.0.1:3000)"
