#!/bin/sh
# Stages the Windows x64 package tree in DEST (an absolute path): the common package, the official Node.js Windows runtime
# for this script's Node version, the launchers, and the install and uninstall scripts. Run it on any machine with curl and unzip.
set -eu

DEST=${1:?usage: stage-windows.sh <absolute destination>}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
NODE_VERSION=$(node -p process.versions.node)
NODE_ZIP="node-v$NODE_VERSION-win-x64.zip"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

sh "$ROOT/scripts/stage-common.sh" "$DEST"
cp "$ROOT/packaging/windows/agentbase.cmd" "$ROOT/packaging/windows/serve.vbs" "$DEST/bin/"
cp "$ROOT/packaging/windows/install.ps1" "$ROOT/packaging/windows/install.cmd" \
   "$ROOT/packaging/windows/uninstall.ps1" "$ROOT/packaging/windows/uninstall.cmd" "$DEST/"

# The Windows runtime is the official build of the same Node version, verified against the release's checksums.
curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/$NODE_ZIP" -o "$WORK/$NODE_ZIP"
curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" -o "$WORK/SHASUMS256.txt"
(cd "$WORK" && grep " $NODE_ZIP\$" SHASUMS256.txt | sha256sum -c - >/dev/null)
unzip -q -j "$WORK/$NODE_ZIP" "node-v$NODE_VERSION-win-x64/node.exe" -d "$DEST/runtime"
