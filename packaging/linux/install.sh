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

# A server or daemon started outside the service (a terminal's `agentbase serve`, or one left by an older install) still runs from
# the old files. Stop every process whose program or command line is in the install directory, so none keeps the old version.
# TERM first, then KILL after 5 seconds. The installer's own process is not under $PREFIX, so it is never matched.
stop_old_processes() {
  pids=""
  for proc in /proc/[0-9]*; do
    pid=${proc#/proc/}
    exe=$(readlink "$proc/exe" 2>/dev/null || true)
    cmd=$(cat "$proc/cmdline" 2>/dev/null | tr '\0' ' ' || true)
    case "$exe $cmd" in
      *"$PREFIX/"*) pids="$pids $pid" ;;
    esac
  done
  [ -n "$pids" ] || return 0
  echo "stopping older agentbase processes:$pids"
  kill -TERM $pids 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    left=""
    for pid in $pids; do [ -d "/proc/$pid" ] && left="$left $pid"; done
    [ -n "$left" ] || return 0
    sleep 0.5
  done
  kill -KILL $left 2>/dev/null || true
}
stop_old_processes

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

DATA_DIR="${AGENTBASE_HOME:-$HOME/.agentbase}"
mkdir -p "$DATA_DIR"
# init creates config.json and the database. It runs before the port is chosen, because it is what creates config.json.
if [ ! -e "$DATA_DIR/config.json" ]; then
  "$PREFIX/bin/agentbase" init
fi

# The port the API listens on: the one in config.json (3000 by default) when nothing else holds it, else a free port the OS picks.
# The service is stopped at this point, so a port it held is free. The desktop app reads the same file, so it follows the choice.
PORT=$("$PREFIX/runtime/node" -e '
const net = require("net");
const fs = require("fs");
const file = process.argv[1];
const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
const free = (port) => new Promise((ok) => {
  const s = net.createServer();
  s.once("error", () => ok(false));
  s.listen(port, "127.0.0.1", () => s.close(() => ok(true)));
});
const anyFree = () => new Promise((ok) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); });
});
(async () => {
  let port = cfg.port ?? 3000;
  if (!(await free(port))) port = await anyFree();
  if (port !== cfg.port) {
    cfg.port = port;
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
  }
  console.log(port);
})();
' "$DATA_DIR/config.json")

systemctl --user daemon-reload
systemctl --user enable agentbase.service >/dev/null
systemctl --user restart agentbase.service

# The desktop app opens ADEs from the source tree named in desktop.json. Write the installed path once, and never overwrite
# a file that is already there (it may hold a cloud block).
if [ ! -e "$DATA_DIR/desktop.json" ]; then
  printf '{\n  "agentbaseRepo": "%s"\n}\n' "$PREFIX" > "$DATA_DIR/desktop.json"
fi

VERSION=$("$PREFIX/bin/agentbase" --version)
echo "agentbase $VERSION installed in $PREFIX"
echo "command: $BIN_DIR/agentbase (add $BIN_DIR to PATH if it is not there)"
echo "server:  systemctl --user status agentbase   (starts at login; listens on 127.0.0.1:$PORT)"
