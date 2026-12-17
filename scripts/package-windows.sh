#!/bin/sh
# Builds the Windows x64 package: release/agentbase-<version>-win-x64.zip. Unzip it, then run install.cmd.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
VERSION=$(node -p "require('$ROOT/package.json').version")
NAME="agentbase-$VERSION-win-x64"
OUT="$ROOT/release/$NAME"

sh "$ROOT/scripts/stage-windows.sh" "$OUT"
rm -f "$ROOT/release/$NAME.zip"
(cd "$ROOT/release" && zip -qr "$NAME.zip" "$NAME")
echo "$ROOT/release/$NAME.zip"
