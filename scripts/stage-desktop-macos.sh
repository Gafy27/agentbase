#!/bin/sh
# Stages the server package the macOS desktop app carries as a resource, in apps/desktop/src-tauri/resources/agentbase.
# On launch the app runs the package's install.sh when the installed server is missing or a different version (server.rs).
# Run on a Mac before `tauri build`. The folder keeps its tracked README.md, which is what a development build sees.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DEST="$ROOT/apps/desktop/src-tauri/resources/agentbase"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

sh "$ROOT/scripts/stage-macos.sh" "$WORK/agentbase"
cp "$ROOT/packaging/macos/install.sh" "$ROOT/packaging/macos/agentbase.plist.in" "$WORK/agentbase/"
chmod 755 "$WORK/agentbase/install.sh"

find "$DEST" -mindepth 1 -maxdepth 1 ! -name README.md ! -name .gitignore -exec rm -rf {} +
# The server package has its own README.md, which would replace the tracked one: keep the tracked one.
cp "$DEST/README.md" "$WORK/README.md"
cp -R "$WORK/agentbase/." "$DEST/"
cp "$WORK/README.md" "$DEST/README.md"
echo "$DEST"
