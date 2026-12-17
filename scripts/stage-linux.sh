#!/bin/sh
# Stages the Linux x86_64 runtime tree in DEST (an absolute path): the common package plus the Node runtime and launcher.
# package-linux.sh (tarball) and package-deb.sh (.deb) both start from this tree.
set -eu

DEST=${1:?usage: stage-linux.sh <absolute destination>}
ROOT=$(cd "$(dirname "$0")/.." && pwd)

sh "$ROOT/scripts/stage-common.sh" "$DEST"
cp "$ROOT/packaging/linux/launcher.sh" "$DEST/bin/agentbase"
chmod 755 "$DEST/bin/agentbase"

# The runtime is the Node this script runs on. Pin an official Node build here before a release.
cp "$(command -v node)" "$DEST/runtime/node"
chmod 755 "$DEST/runtime/node"
