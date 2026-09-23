#!/bin/sh
# Build the web app and publish it to this deployment's site URL
# (<deployment>.convex.site), next to the agent API. Uses .env.local.
set -eu
cd "$(dirname "$0")/.."
SITE=$(grep -E '^VITE_CONVEX_SITE_URL=' .env.local | cut -d= -f2)
[ -n "$SITE" ] || { echo "No VITE_CONVEX_SITE_URL in .env.local; run npx convex dev once." >&2; exit 1; }
npx convex dev --once
VITE_WORKOS_REDIRECT_URI="$SITE/callback" npx vite build
npx @convex-dev/static-hosting upload --dist dist
echo "Live at $SITE"
