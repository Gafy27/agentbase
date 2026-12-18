#!/bin/sh
# Stages the platform-independent part of a package in DEST (an absolute path): the compiled CLI and server, their assets,
# the image recipe, and the production dependencies. stage-linux.sh and stage-windows.sh add the runtime and launcher.
# Run from the repo with its dependencies installed (npm ci).
set -eu

DEST=${1:?usage: stage-common.sh <absolute destination>}
ROOT=$(cd "$(dirname "$0")/.." && pwd)

cd "$ROOT"
npm run build >/dev/null

rm -rf "$DEST"
mkdir -p "$DEST/bin" "$DEST/runtime"
cp -R dist image src "$DEST/"
# The ADE runs from source (node apps/ade/cli.ts) and imports ../../src, so it ships with the server source.
mkdir -p "$DEST/apps"
cp -R apps/ade "$DEST/apps/"
cp package.json package-lock.json README.md LICENSE NOTICE "$DEST/"

# Production dependencies only, installed from the lockfile, with no install scripts run.
(cd "$DEST" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)
