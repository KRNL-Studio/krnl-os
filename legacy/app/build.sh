#!/bin/bash
# Build Atlas.app and install it.
#
# SwiftPM cannot build anything on this machine (Command Line Tools ships a
# PackageDescription dylib missing Package.__allocating_init, so every manifest
# fails to link). swiftc directly is both the only option and faster.
#
#   ./build.sh            build into ./build
#   ./build.sh install    build, then install to /Applications

set -euo pipefail
cd "$(dirname "$0")"

APP="build.noindex/Atlas.app"
SDK="$(xcrun --show-sdk-path)"
BUNDLE_ID="studio.krnl.atlas"

mkdir -p build.noindex

# ---------------------------------------------------------------- icon
# The icon is the KRNL product icon (yellow cards and arrow on the ink tile),
# drawn once as icon/AppIcon.svg and checked in as a rendered iconset on the
# macOS grid (824 px tile centred in 1024). iconutil rebuilds the icns from the
# iconset whenever the iconset changes; the checked-in icns is the fallback if
# iconutil fails, so a build never ships without an icon.
if [ ! -f build.noindex/AppIcon.icns ] || [ -n "$(find icon/AppIcon.iconset -newer build.noindex/AppIcon.icns 2>/dev/null)" ]; then
  iconutil -c icns icon/AppIcon.iconset -o build.noindex/AppIcon.icns 2>/dev/null \
    || cp icon/AppIcon.icns build.noindex/AppIcon.icns
fi

# ---------------------------------------------------------------- bundle
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/web"

swiftc \
  -swift-version 5 \
  -target arm64-apple-macos14.0 \
  -sdk "$SDK" \
  -O \
  -framework AppKit -framework WebKit -framework CryptoKit -framework Carbon \
  -o "$APP/Contents/MacOS/Atlas" \
  shell/main.swift

cp -R web/. "$APP/Contents/Resources/web/"
[ -f build.noindex/AppIcon.icns ] && cp build.noindex/AppIcon.icns "$APP/Contents/Resources/AppIcon.icns"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Atlas</string>
  <key>CFBundleDisplayName</key><string>Atlas</string>
  <key>CFBundleExecutable</key><string>Atlas</string>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1</string>
  <key>CFBundleVersion</key><string>$(date +%Y%m%d%H%M)</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
  <key>NSHumanReadableCopyright</key><string>Rohit</string>
</dict>
</plist>
PLIST

printf 'APPL????' > "$APP/Contents/PkgInfo"
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true

echo "built $APP"

# ---------------------------------------------------------------- install
if [ "${1:-}" = "install" ]; then
  DEST="/Applications/Atlas.app"
  if [ ! -w /Applications ]; then
    mkdir -p "$HOME/Applications"; DEST="$HOME/Applications/Atlas.app"
  fi

  # Only ever replace our own bundle, never something else sharing the name.
  if [ -e "$DEST" ]; then
    EXISTING="$(defaults read "$DEST/Contents/Info" CFBundleIdentifier 2>/dev/null || echo "")"
    if [ "$EXISTING" != "$BUNDLE_ID" ]; then
      echo "refusing to replace $DEST (bundle id '$EXISTING', expected '$BUNDLE_ID')"
      exit 1
    fi
    WAS_RUNNING=0
    pgrep -x Atlas >/dev/null && WAS_RUNNING=1
    osascript -e 'quit app "Atlas"' >/dev/null 2>&1 || true
    # Wait for it to actually exit. A fixed sleep raced the shutdown and left
    # `open -a Atlas` failing with -600 against a half-dead process.
    for _ in $(seq 1 40); do pgrep -x Atlas >/dev/null || break; sleep 0.25; done
    pgrep -x Atlas >/dev/null && { pkill -x Atlas; sleep 1; }
  fi

  # Update the bundle's contents in place rather than deleting and recreating it.
  # Deleting gives the new bundle a different inode, and the Dock, which tracks
  # recent apps by bookmark rather than by path, stops recognising it as the app
  # already listed and adds a second entry. That is where the duplicate Atlas
  # icons came from: one more every time it was rebuilt.
  mkdir -p "$DEST"
  rsync -a --delete "$APP/" "$DEST/"
  codesign --force --deep --sign - "$DEST" >/dev/null 2>&1 || true
  xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister \
    -f "$DEST" >/dev/null 2>&1 || true
  echo "installed $DEST"

  # The agent server lives outside the repo so client config keeps working across
  # branches and worktrees. MCP over stdio is an open protocol, so this is not
  # Claude-specific: any MCP client can run it.
  SUPPORT="$HOME/Library/Application Support/Atlas"
  mkdir -p "$SUPPORT/mcp"
  cp mcp/server.mjs "$SUPPORT/mcp/server.mjs"
  chmod +x "$SUPPORT/mcp/server.mjs"
  # The app and the agents must agree on what an event means, so they run the
  # same file. It travels with the server rather than being read out of the app
  # bundle, which is a path the server has no business knowing.
  cp web/work-core.js "$SUPPORT/mcp/work-core.js"
  echo "agent server: $SUPPORT/mcp/server.mjs"

  # Put it back the way we found it, so an update does not leave the app closed.
  if [ "${WAS_RUNNING:-0}" = "1" ] || [ "${2:-}" = "--launch" ]; then
    sleep 0.5
    open "$DEST" || true
    echo "relaunched"
  fi
fi
