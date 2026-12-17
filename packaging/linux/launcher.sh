#!/bin/sh
# The agentbase command in a Linux package: runs the bundled Node runtime on the CLI entry point, wherever the package is installed.
# $0 may be a symlink (~/.local/bin/agentbase), so resolve it to find the package.
SELF=$(readlink -f "$0")
DIR=$(cd "$(dirname "$SELF")/.." && pwd)
exec "$DIR/runtime/node" "$DIR/dist/cli/bin.js" "$@"
