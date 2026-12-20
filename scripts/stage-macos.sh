#!/bin/sh
# Stages the macOS runtime tree in DEST (an absolute path): the common package plus a universal Node runtime (Apple Silicon and
# Intel in one file, like the universal app that carries it) and the launcher.
set -eu

DEST=${1:?usage: stage-macos.sh <absolute destination>}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

sh "$ROOT/scripts/stage-common.sh" "$DEST"
cp "$ROOT/packaging/macos/launcher.sh" "$DEST/bin/agentbase"
chmod 755 "$DEST/bin/agentbase"

# The runtime is the official Node build of the version this script runs on, for both architectures, joined with lipo.
VERSION=$(node -p process.version)
curl --proto '=https' --fail --silent --show-error --location "https://nodejs.org/dist/$VERSION/SHASUMS256.txt" -o "$WORK/SHASUMS256.txt"
for arch in arm64 x64; do
  name="node-$VERSION-darwin-$arch"
  curl --proto '=https' --fail --silent --show-error --location "https://nodejs.org/dist/$VERSION/$name.tar.gz" -o "$WORK/$name.tar.gz"
  (cd "$WORK" && grep " $name.tar.gz\$" SHASUMS256.txt | shasum -a 256 -c -)
  tar -xzf "$WORK/$name.tar.gz" -C "$WORK" "$name/bin/node"
done
lipo -create "$WORK/node-$VERSION-darwin-arm64/bin/node" "$WORK/node-$VERSION-darwin-x64/bin/node" -output "$DEST/runtime/node"
chmod 755 "$DEST/runtime/node"
