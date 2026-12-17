#!/bin/sh
# Stages the server package the Linux desktop app carries as a resource, in apps/desktop/src-tauri/resources/agentbase.
# On launch the app runs the package's install.sh when the installed server is missing or a different version. Run before
# `tauri build` on Linux x86_64. The folder keeps its tracked README.md, which is what a development build sees.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DEST="$ROOT/apps/desktop/src-tauri/resources/agentbase"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

sh "$ROOT/scripts/stage-linux.sh" "$WORK/agentbase"
cp "$ROOT/packaging/linux/install.sh" "$ROOT/packaging/linux/uninstall.sh" "$ROOT/packaging/linux/agentbase.service.in" "$WORK/agentbase/"
chmod 755 "$WORK/agentbase/install.sh" "$WORK/agentbase/uninstall.sh"

# The placeholder README and .gitignore are tracked, so they are kept as they are. The server package's own README is not copied.
cp "$DEST/README.md" "$WORK/README.md.keep"
find "$DEST" -mindepth 1 ! -name README.md ! -name .gitignore -exec rm -rf {} +
cp -R "$WORK/agentbase/." "$DEST/"
rm -f "$DEST/README.md"
cp "$WORK/README.md.keep" "$DEST/README.md"
echo "$DEST"
