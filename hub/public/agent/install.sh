#!/bin/sh
# Keep the KRNL OS runner (and, if you ask, the history watcher) on: start at login, restart if it stops.
#
#   sh ~/.atlas/install.sh            the runner (macOS LaunchAgent, Linux systemd --user)
#   sh ~/.atlas/install.sh history    the history watcher: imports your Claude Code and Codex chats as they
#                                     happen and, once a session has been quiet, summarises and labels it
#                                     (add --no-label on all but one machine: labelling reads the account's
#                                     history, so one always-on machine is enough)
#   sh ~/.atlas/install.sh uninstall  stop and remove both
#
# Expects ~/.atlas/agent.json (chmod 600) and the scripts it runs. The history watcher is opt-in: it sends
# your chat history (secrets stripped) to your own KRNL OS account, so it is never started by connecting a device.
set -eu

DIR="$HOME/.atlas"
CONFIG="$DIR/agent.json"
die() { printf '%s\n' "$*" >&2; exit 1; }

case "$(uname -s)" in Darwin) OS=mac ;; Linux) OS=linux ;; *) OS=other ;; esac

# service NAME LABEL SCRIPT ARGS
remove() {
  case "$OS" in
    mac) launchctl bootout "gui/$(id -u)/$2" 2>/dev/null || true; rm -f "$HOME/Library/LaunchAgents/$2.plist" ;;
    linux) systemctl --user disable --now "$1.service" 2>/dev/null || true; rm -f "$HOME/.config/systemd/user/$1.service"; systemctl --user daemon-reload ;;
  esac
}

if [ "${1:-}" = uninstall ]; then
  case "$OS" in
    other) echo 'Windows: schtasks /Delete /TN AtlasRunner /F' ;;
    *) remove atlas-runner dev.atlas.runner; remove atlas-history-watch dev.atlas.history; echo "Removed." ;;
  esac
  exit 0
fi

NODE=$(command -v node || true)
[ -n "$NODE" ] || die "node is not on PATH; KRNL OS needs Node 18+."
[ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -ge 18 ] || die "Node $("$NODE" -v) is too old; KRNL OS needs 18+."
[ -f "$CONFIG" ] || die "Missing $CONFIG. Copy it from Agents → Connect a device."
chmod 600 "$CONFIG"

if [ "${1:-}" = history ]; then
  shift
  NAME=atlas-history-watch; LABEL=dev.atlas.history; SCRIPT="$DIR/atlas-history.mjs"; ARGS="watch $*"; LOG=atlas-history.log
  [ -f "$SCRIPT" ] || die "Missing $SCRIPT."
  DESC="KRNL OS history watcher"
else
  NAME=atlas-runner; LABEL=dev.atlas.runner; SCRIPT="$DIR/atlas-runner.mjs"; ARGS=; LOG=atlas-runner.log
  [ -f "$SCRIPT" ] || die "Missing $SCRIPT. Download it from KRNL OS: Agents → Connect a device."
  "$NODE" "$SCRIPT" --check || die "Fix the config above, then run this again."
  DESC="KRNL OS runner"
fi

case "$OS" in
  mac)
    PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
    ARGXML=""; for a in $ARGS; do ARGXML="$ARGXML<string>$a</string>"; done
    mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
    cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$SCRIPT</string>$ARGXML</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$PATH</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/$LOG</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/$LOG</string>
</dict></plist>
PL
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    echo "$DESC is on. Logs: ~/Library/Logs/$LOG"
    ;;
  linux)
    UNIT="$HOME/.config/systemd/user/$NAME.service"
    mkdir -p "$(dirname "$UNIT")"
    cat > "$UNIT" <<UN
[Unit]
Description=$DESC
After=network-online.target

[Service]
ExecStart=$NODE $SCRIPT $ARGS
Environment=PATH=$PATH
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
UN
    systemctl --user daemon-reload
    systemctl --user enable --now "$NAME.service"
    echo "$DESC is on. Logs: journalctl --user -u $NAME -f"
    echo "To keep it running while logged out: loginctl enable-linger $USER"
    ;;
  *)
    echo "Windows: schtasks /Create /TN $NAME /SC ONLOGON /TR \"node %USERPROFILE%\\.atlas\\$(basename "$SCRIPT") $ARGS\""
    ;;
esac
