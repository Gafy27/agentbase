#!/bin/sh
# Builds the Linux x86_64 tarball: the runtime tree from stage-linux.sh plus install.sh and uninstall.sh (no root needed).
# Output: release/agentbase-<version>-linux-x64.tar.gz
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
VERSION=$(node -p "require('$ROOT/package.json').version")
NAME="agentbase-$VERSION-linux-x64"
OUT="$ROOT/release/$NAME"

sh "$ROOT/scripts/stage-linux.sh" "$OUT"
cp packaging/linux/install.sh packaging/linux/uninstall.sh packaging/linux/agentbase.service.in "$OUT/"
chmod 755 "$OUT/install.sh" "$OUT/uninstall.sh"

tar -C "$ROOT/release" -czf "$ROOT/release/$NAME.tar.gz" "$NAME"
echo "$ROOT/release/$NAME.tar.gz"
