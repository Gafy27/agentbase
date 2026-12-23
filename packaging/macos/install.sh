#!/bin/sh
# Installs agentbase for the current user on macOS. No root: the program goes to ~/.local/share/agentbase, the command to
# ~/.local/bin, and a launchd agent starts the server at login and starts it again when it stops unexpectedly.
# The macOS counterpart of packaging/linux/install.sh, with the same paths, so the desktop app finds the install the same way.
# Run it again to upgrade. The data directory (~/.agentbase) is never touched, except that init creates it on a first install.
set -eu

SRC=$(cd "$(dirname "$0")" && pwd)
PREFIX="${AGENTBASE_PREFIX:-$HOME/.local/share/agentbase}"
BIN_DIR="$HOME/.local/bin"
AGENT_DIR="$HOME/Library/LaunchAgents"
LABEL=dev.agentbase.server
PLIST="$AGENT_DIR/$LABEL.plist"
DOMAIN="gui/$(id -u)"

[ "$(uname -s)" = Darwin ] || { echo "this package is for macOS" >&2; exit 1; }

# Stop the running server before its files are replaced, then start it again on the new version.
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true

# A server started outside launchd (a terminal's `agentbase serve`, or one left by an older install) still runs from the old
# files. Stop every process whose command line is in the install directory: TERM first, then KILL after 5 seconds.
stop_old_processes() {
  pids=$(pgrep -f "$PREFIX/" || true)
  [ -n "$pids" ] || return 0
  echo "stopping older agentbase processes:" $pids
  kill -TERM $pids 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    left=""
    for pid in $pids; do kill -0 "$pid" 2>/dev/null && left="$left $pid"; done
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
rm -f "$PREFIX.new/install.sh" "$PREFIX.new/agentbase.plist.in"
# A copy out of the app bundle may carry the download quarantine, which would stop the Node runtime from starting.
xattr -dr com.apple.quarantine "$PREFIX.new" 2>/dev/null || true
rm -rf "$PREFIX"
mv "$PREFIX.new" "$PREFIX"
# The app bundle may not keep file modes on its resources, so make the command and the runtime executable again.
chmod 755 "$PREFIX/bin/agentbase" "$PREFIX/runtime/node"

mkdir -p "$BIN_DIR" "$AGENT_DIR"
ln -sfn "$PREFIX/bin/agentbase" "$BIN_DIR/agentbase"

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

sed -e "s|@PREFIX@|$PREFIX|g" -e "s|@HOME@|$HOME|g" "$SRC/agentbase.plist.in" > "$PLIST"
launchctl bootstrap "$DOMAIN" "$PLIST"
launchctl kickstart -k "$DOMAIN/$LABEL" 2>/dev/null || true

# The desktop app opens ADEs from the source tree named in desktop.json. Write the installed path once, and never overwrite
# a file that is already there (it may hold a cloud block).
if [ ! -e "$DATA_DIR/desktop.json" ]; then
  printf '{\n  "agentbaseRepo": "%s"\n}\n' "$PREFIX" > "$DATA_DIR/desktop.json"
fi

VERSION=$("$PREFIX/bin/agentbase" --version)
echo "agentbase $VERSION installed in $PREFIX"
echo "command: $BIN_DIR/agentbase (add $BIN_DIR to PATH if it is not there)"
echo "server:  launchctl print gui/$(id -u)/$LABEL   (starts at login; listens on 127.0.0.1:$PORT; log in $DATA_DIR/server.log)"
