#!/bin/sh
# The agentbase command in a macOS package: runs the bundled Node runtime on the CLI entry point, wherever the package is installed.
# $0 may be a symlink (~/.local/bin/agentbase). macOS before 12.3 has no `readlink -f`, so follow the links one at a time.
SELF=$0
while [ -L "$SELF" ]; do
  LINK=$(readlink "$SELF")
  case "$LINK" in
    /*) SELF=$LINK ;;
    *) SELF=$(dirname "$SELF")/$LINK ;;
  esac
done
DIR=$(cd "$(dirname "$SELF")/.." && pwd)
exec "$DIR/runtime/node" "$DIR/dist/cli/bin.js" "$@"
