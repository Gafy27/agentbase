#!/bin/sh
# Builds release/agentbase-server_<version>_amd64.deb (the package is agentbase-server; the desktop app's .deb is agentbase).
# Installing it with `sudo apt install ./<file>.deb` puts the agentbase command
# in /usr/bin, the program in /opt/agentbase, and enables the server as a user service for every user at their next login.
# Each user's data stays in ~/.agentbase. Run on x86_64 Linux with the repo's dependencies installed (npm ci).
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
VERSION=$(node -p "require('$ROOT/package.json').version")
STAGE="$ROOT/release/deb-root"
DEB="$ROOT/release/agentbase-server_${VERSION}_amd64.deb"

rm -rf "$STAGE"
sh "$ROOT/scripts/stage-linux.sh" "$STAGE/opt/agentbase"

mkdir -p "$STAGE/usr/bin" "$STAGE/usr/lib/systemd/user" "$STAGE/usr/share/doc/agentbase-server" "$STAGE/DEBIAN"
ln -s /opt/agentbase/bin/agentbase "$STAGE/usr/bin/agentbase"
sed "s|@PREFIX@|/opt/agentbase|g" "$ROOT/packaging/linux/agentbase.service.in" > "$STAGE/usr/lib/systemd/user/agentbase.service"
cp "$ROOT/LICENSE" "$ROOT/NOTICE" "$STAGE/usr/share/doc/agentbase-server/"

sed "s|@VERSION@|$VERSION|" "$ROOT/packaging/deb/control.in" > "$STAGE/DEBIAN/control"
cp "$ROOT/packaging/deb/postinst" "$ROOT/packaging/deb/prerm" "$STAGE/DEBIAN/"
chmod 755 "$STAGE/DEBIAN/postinst" "$STAGE/DEBIAN/prerm"

dpkg-deb --root-owner-group --build "$STAGE" "$DEB" >/dev/null
rm -rf "$STAGE"
echo "$DEB"
