#!/bin/sh
# Installs agentbase on this computer and starts it at login. Nothing is configured by hand: the local token, the sealing key and the
# database are made the first time, and the server runs as a user service (systemd on Linux, a LaunchAgent on macOS).
#
#   sh install.sh                 installs the package named "agentbase" from npm
#   sh install.sh <package>       installs another package: a tarball path, a folder or a URL to a tarball
#
# Needs node >= 22.18 and npm. Installs with `npm install -g`, so the global prefix must be writable.
set -eu

package="${1:-agentbase}"

command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 \
  || { echo "agentbase needs node >= 22.18 and npm" >&2; exit 1; }
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' \
  || { echo "agentbase needs node >= 22.18, found $(node -v)" >&2; exit 1; }

echo "installing $package"
npm install -g --no-audit --no-fund "$package"

pkg="$(npm root -g)/agentbase"
cli="$(npm prefix -g)/bin/agentbase"
server="$pkg/dist/api/main.js"
[ -f "$server" ] || { echo "installed package has no server at $server" >&2; exit 1; }
node_bin="$(command -v node)"

# First run only: writes ~/.agentbase/config.json and the database. A second install keeps what is there.
if [ ! -f "$HOME/.agentbase/config.json" ]; then
  "$cli" init
fi

case "$(uname -s)" in
  Linux)
    if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then
      echo "no systemd user session here: start the server yourself with: $node_bin $server" >&2
      exit 1
    fi
    unit_dir="$HOME/.config/systemd/user"
    mkdir -p "$unit_dir"
    cat > "$unit_dir/agentbase.service" <<EOF
[Unit]
Description=agentbase server
After=network-online.target

[Service]
ExecStart=$node_bin $server
WorkingDirectory=$HOME
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now agentbase.service
    ;;
  Darwin)
    agent_dir="$HOME/Library/LaunchAgents"
    label="com.agentbase.server"
    mkdir -p "$agent_dir"
    plist="$agent_dir/$label.plist"
    cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>$node_bin</string>
    <string>$server</string>
  </array>
  <key>WorkingDirectory</key><string>$HOME</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
EOF
    launchctl bootout "gui/$(id -u)/$label" >/dev/null 2>&1 || true
    launchctl bootstrap "gui/$(id -u)" "$plist"
    ;;
  *)
    echo "unsupported system: $(uname -s). Start the server yourself with: $node_bin $server" >&2
    exit 1
    ;;
esac

# The server takes a moment to listen. Wait for the CLI to reach it.
i=0
until "$cli" machines list >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -ge 20 ]; then
    echo "agentbase installed, but the server did not answer. Check its log: journalctl --user -u agentbase (Linux)" >&2
    exit 1
  fi
  sleep 1
done

echo "agentbase $("$cli" --version) is running and starts at login."
echo "Last step: add a sandbox provider key, for example: agentbase provider add e2b"
