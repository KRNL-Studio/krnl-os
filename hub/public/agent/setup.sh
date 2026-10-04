#!/bin/sh
# Connect this machine to Atlas. Agents in Atlas then run here through Claude
# Code and Codex, signed in with your own subscriptions.
#
#   curl -fsSL <atlas>/agent/setup.sh | sh -s -- <atlas> <convex site> <code>
#
# Agents → Connect a device in Atlas shows the command with all three filled in.
set -eu

WEB=${1:-}; SITE=${2:-}; CODE=${3:-}
[ -n "$WEB" ] && [ -n "$SITE" ] && [ -n "$CODE" ] || { echo "usage: setup.sh <atlas url> <convex site url> <code>" >&2; exit 1; }
DIR="$HOME/.atlas"

command -v node >/dev/null 2>&1 || { echo "Atlas needs Node 18+. Install it from https://nodejs.org and run this again." >&2; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] || { echo "Node $(node -v) is too old; Atlas needs 18+." >&2; exit 1; }

mkdir -p "$DIR" && chmod 700 "$DIR"
for f in atlas-runner.mjs atlas-live.mjs atlas-feed.mjs atlas-watch.mjs atlas-mcp.mjs atlas-history.mjs atlas-history-label.mjs install.sh; do
  curl -fsSL "$WEB/agent/$f" -o "$DIR/$f"
done

# The Convex client lets the runner and the board feed wait on a live subscription instead of
# polling (an idle device then costs nothing). Without npm they still work, polling slowly.
if command -v npm >/dev/null 2>&1; then
  [ -f "$DIR/package.json" ] || printf '{ "private": true, "type": "module" }\n' > "$DIR/package.json"
  npm install --prefix "$DIR" --no-audit --no-fund --silent convex@^1.44.0 >/dev/null 2>&1 && echo "✓ live updates (no polling)" || echo "! could not install convex; Atlas will poll slowly instead"
fi

node "$DIR/atlas-runner.mjs" --pair "$SITE" "$CODE"

# The Atlas tools in your own Claude Code and Codex sessions too, not only in runs.
if command -v claude >/dev/null 2>&1; then
  claude mcp remove --scope user atlas >/dev/null 2>&1 || true
  claude mcp add --scope user atlas -- node "$DIR/atlas-mcp.mjs" >/dev/null && echo "✓ Atlas tools added to Claude Code"
fi
if command -v codex >/dev/null 2>&1; then
  codex mcp remove atlas >/dev/null 2>&1 || true
  codex mcp add atlas -- node "$DIR/atlas-mcp.mjs" >/dev/null && echo "✓ Atlas tools added to Codex"
fi

sh "$DIR/install.sh"
echo
echo "Done. Mention an agent in Atlas and it starts here."
echo "Agents may work anywhere in your home folder; narrow \"dirs\" in $DIR/agent.json if you like."
