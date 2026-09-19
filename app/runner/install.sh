#!/bin/sh
# Install the Atlas runner so this device can be summoned.
#
#   ./install.sh            copy to ~/.atlas/runner/ and start at login
#   ./install.sh uninstall  stop it and remove the service (files stay)
#
# macOS gets a LaunchAgent, Linux a systemd --user unit. Windows is printed,
# not done: Task Scheduler is a one-liner and doing it from sh is not.

set -eu

LABEL=studio.krnl.atlas-runner
DEST="$HOME/.atlas/runner"
CONFIG="${ATLAS_AGENT_CONFIG:-$HOME/.atlas-agent.json}"
SRC=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UNIT="$HOME/.config/systemd/user/atlas-runner.service"
LOG_MAC="$HOME/Library/Logs/atlas-runner.log"

die() { printf '%s\n' "$*" >&2; exit 1; }

case "$(uname -s)" in
  Darwin) OS=mac ;;
  Linux)  OS=linux ;;
  *)      OS=other ;;
esac

# ---------------------------------------------------------------- uninstall

if [ "${1:-}" = "uninstall" ]; then
  case "$OS" in
    mac)
      [ -f "$PLIST" ] && launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
      [ -f "$PLIST" ] && launchctl unload "$PLIST" 2>/dev/null || true
      rm -f "$PLIST"
      echo "Removed $PLIST. The runner stops at the next check; $DEST and your config are untouched."
      ;;
    linux)
      systemctl --user disable --now atlas-runner.service 2>/dev/null || true
      rm -f "$UNIT"
      systemctl --user daemon-reload 2>/dev/null || true
      echo "Removed $UNIT. $DEST and your config are untouched."
      ;;
    *)
      echo "Windows: schtasks /Delete /TN AtlasRunner /F"
      ;;
  esac
  exit 0
fi

# ---------------------------------------------------------------- checks

NODE=$(command -v node || true)
[ -n "$NODE" ] || die "node is not on PATH. The runner needs Node 18 or newer."
NODE_MAJOR=$("$NODE" -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 18 ] || die "node $("$NODE" -v) is too old; the runner needs 18 or newer (it uses fetch)."

# The config is the whole thing: url, key, device, which agents this box offers,
# and which directories they may work in. Refusing here is better than a service
# that boot-loops on a missing file.
if [ ! -f "$CONFIG" ]; then
  DEVICE=$(hostname | cut -d. -f1 | tr '[:upper:]' '[:lower:]')
  cat >&2 <<EOF
There is no $CONFIG, so there is nothing to install yet.

Write it, then run this again. Something like:

{
  "url": "https://<project>.supabase.co/functions/v1/atlas-share",
  "key": "<the workspace key>",
  "device": "$DEVICE",
  "agents": {
    "claude-code": { "cmd": ["claude", "-p", "{prompt}"] },
    "codex":       { "cmd": ["codex", "exec", "{prompt}"] }
  },
  "dirs": { "default": "~/code", "Atlas": "~/Desktop/atlas" },
  "maxConcurrent": 1,
  "timeoutMinutes": 60
}

Then: chmod 600 $CONFIG
EOF
  exit 1
fi

# The key in there is the whole workspace, so nobody else on this box gets to read it.
MODE=$(stat -f '%Lp' "$CONFIG" 2>/dev/null || stat -c '%a' "$CONFIG" 2>/dev/null || echo 600)
MODE=$(printf '%03d' "$MODE" 2>/dev/null || echo "$MODE")
case "$MODE" in
  *00) : ;;
  *) die "$CONFIG is mode $MODE — it holds the workspace key and other accounts can read it. Run: chmod 600 $CONFIG" ;;
esac

# ---------------------------------------------------------------- copy
#
# A stable location, so the service does not break when this checkout moves.
# work-core.js travels with it: the runner, the app and the MCP server must all
# reduce events the same way.

CORE=""
for c in "$SRC/work-core.js" "$SRC/../web/work-core.js" "$SRC/../mcp/work-core.js"; do
  [ -f "$c" ] && { CORE=$c; break; }
done
[ -n "$CORE" ] || die "cannot find work-core.js next to $SRC — run this from the Atlas checkout."

mkdir -p "$DEST"
cp "$SRC/atlas-runner.mjs" "$DEST/atlas-runner.mjs"
cp "$CORE" "$DEST/work-core.js"
chmod 755 "$DEST/atlas-runner.mjs"
echo "Installed $DEST/atlas-runner.mjs (+ work-core.js)"

# Say now what is wrong, rather than let a KeepAlive service discover it every
# ten seconds. Not fatal: installing on a train is a legitimate thing to do.
"$NODE" "$DEST/atlas-runner.mjs" --config "$CONFIG" --check ||
  echo "(installing anyway — the service will keep trying, and \`atlas-runner.mjs --check\` will tell you when it is happy)"

# ---------------------------------------------------------------- service

case "$OS" in
  mac)
    mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG_MAC")"
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>$DEST/atlas-runner.mjs</string>
    <string>--config</string>
    <string>$CONFIG</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$PATH</string>
    <key>HOME</key><string>$HOME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$LOG_MAC</string>
  <key>StandardErrorPath</key><string>$LOG_MAC</string>
</dict>
</plist>
EOF
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || launchctl load "$PLIST"
    echo "Loaded $LABEL. Logs: $LOG_MAC"
    echo "Stop it with: $0 uninstall"
    ;;

  linux)
    mkdir -p "$(dirname "$UNIT")"
    cat > "$UNIT" <<EOF
[Unit]
Description=Atlas runner — starts this device's CLI agents when Atlas asks
After=network-online.target

[Service]
Type=simple
ExecStart=$NODE $DEST/atlas-runner.mjs --config $CONFIG
Environment=PATH=$PATH
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now atlas-runner.service
    echo "Started atlas-runner.service. Logs: journalctl --user -u atlas-runner -f"
    echo "It only runs while you are logged in unless you enable lingering: sudo loginctl enable-linger $USER"
    echo "Stop it with: $0 uninstall"
    ;;

  *)
    cat <<EOF

Files are in place, but this script does not touch Task Scheduler. On Windows,
in a terminal, run this one line (adjust the node path if it differs):

  schtasks /Create /TN AtlasRunner /SC ONLOGON /RL LIMITED /F /TR "\"C:\\Program Files\\nodejs\\node.exe\" \"%USERPROFILE%\\.atlas\\runner\\atlas-runner.mjs\""

Start it now without logging out:  schtasks /Run /TN AtlasRunner
Remove it:                        schtasks /Delete /TN AtlasRunner /F
EOF
    ;;
esac
