#!/bin/sh
# Bring this machine's Atlas kit up to date, and move it to Atlas's current address,
# without connecting the device again:
#
#   curl -fsSL https://atlas.krnl.studio/agent/update.sh | sh
#
# It downloads the current scripts, records the kit's version when they match the signed
# kit.json (after that the runner keeps the kit up to date itself; see atlas-kit.mjs), points
# agent.json at Atlas if it still names the old Convex address, and restarts the runner and
# history watcher if they are installed.
set -eu

WEB=${1:-https://atlas.krnl.studio}
DIR="$HOME/.atlas"
CONFIG="$DIR/agent.json"
[ -f "$CONFIG" ] || { echo "No $CONFIG here. Connect this device from Atlas → Agents → Connect a device." >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "Atlas needs Node 18+." >&2; exit 1; }

# The same files scripts/kit-sign.mjs lists in kit.json, the runner's own modules first.
for f in atlas-kit-recover.mjs atlas-kit.mjs atlas-live.mjs atlas-runner.mjs atlas-feed.mjs atlas-watch.mjs atlas-mcp.mjs atlas-history.mjs atlas-history-label.mjs install.sh update.sh; do
  curl -fsSL "$WEB/agent/$f" -o "$DIR/$f.new" && mv "$DIR/$f.new" "$DIR/$f"
done
echo "✓ scripts updated"
node "$DIR/atlas-kit.mjs" record "$WEB"

node -e '
const fs = require("fs");
const [file, web] = process.argv.slice(1);
const c = JSON.parse(fs.readFileSync(file, "utf8"));
if (/\.convex\.(site|cloud)/.test(String(c.url))) {
  c.url = web;
  delete c.cloud;
  fs.writeFileSync(file, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  console.log("✓ agent.json now points at " + web);
} else console.log("✓ agent.json already points at " + c.url);
' "$CONFIG" "$WEB"

# The Convex client an older kit installed is no longer used.
rm -rf "$DIR/node_modules" "$DIR/package-lock.json"

case "$(uname -s)" in
  Darwin)
    for label in dev.atlas.runner dev.atlas.history; do
      launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 && launchctl kickstart -k "gui/$(id -u)/$label" && echo "✓ restarted $label"
    done ;;
  Linux)
    for unit in atlas-runner atlas-history-watch; do
      systemctl --user is-enabled "$unit" >/dev/null 2>&1 && systemctl --user restart "$unit" && echo "✓ restarted $unit"
    done ;;
esac
# Feeds started by atlas-watch restart themselves with the new scripts.
pkill -f "$DIR/atlas-feed.mjs" 2>/dev/null || true
echo "Done. Restart open Claude Code and Codex sessions to reload the Atlas tools."
