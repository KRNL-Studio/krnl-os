#!/bin/sh
# Keep the Atlas runner on: start it at login and restart it if it stops.
#
#   sh ~/.atlas/install.sh            install (macOS LaunchAgent, Linux systemd --user)
#   sh ~/.atlas/install.sh uninstall  stop and remove the service
#
# Expects ~/.atlas/atlas-runner.mjs and ~/.atlas/agent.json (chmod 600) to exist.
set -eu

DIR="$HOME/.atlas"
RUNNER="$DIR/atlas-runner.mjs"
CONFIG="$DIR/agent.json"
LABEL=dev.atlas.runner
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UNIT="$HOME/.config/systemd/user/atlas-runner.service"
die() { printf '%s\n' "$*" >&2; exit 1; }

case "$(uname -s)" in Darwin) OS=mac ;; Linux) OS=linux ;; *) OS=other ;; esac

if [ "${1:-}" = uninstall ]; then
  case "$OS" in
    mac) launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true; rm -f "$PLIST"; echo "Runner removed." ;;
    linux) systemctl --user disable --now atlas-runner.service 2>/dev/null || true; rm -f "$UNIT"; systemctl --user daemon-reload; echo "Runner removed." ;;
    *) echo 'Windows: schtasks /Delete /TN AtlasRunner /F' ;;
  esac
  exit 0
fi

NODE=$(command -v node || true)
[ -n "$NODE" ] || die "node is not on PATH; the runner needs Node 18+."
[ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -ge 18 ] || die "Node $("$NODE" -v) is too old; the runner needs 18+."
[ -f "$RUNNER" ] || die "Missing $RUNNER. Download it from your Atlas: Agents → Connect a device."
[ -f "$CONFIG" ] || die "Missing $CONFIG. Copy it from Agents → Connect a device."
chmod 600 "$CONFIG"
"$NODE" "$RUNNER" --check || die "Fix the config above, then run this again."

case "$OS" in
  mac)
    mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
    cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$RUNNER</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$PATH</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/atlas-runner.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/atlas-runner.log</string>
</dict></plist>
PL
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    echo "Runner is on. Logs: ~/Library/Logs/atlas-runner.log"
    ;;
  linux)
    mkdir -p "$(dirname "$UNIT")"
    cat > "$UNIT" <<UN
[Unit]
Description=Atlas runner
After=network-online.target

[Service]
ExecStart=$NODE $RUNNER
Environment=PATH=$PATH
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
UN
    systemctl --user daemon-reload
    systemctl --user enable --now atlas-runner.service
    echo "Runner is on. Logs: journalctl --user -u atlas-runner -f"
    echo "To keep it running while logged out: loginctl enable-linger $USER"
    ;;
  *)
    echo "Windows: schtasks /Create /TN AtlasRunner /SC ONLOGON /TR \"node %USERPROFILE%\\.atlas\\atlas-runner.mjs\""
    ;;
esac
