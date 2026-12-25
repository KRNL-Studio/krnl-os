#!/usr/bin/env bash
# Checks a Mac krnld a release is about to give people (krnld-release.yml): signed with KRNL's Developer ID as
# the copy inside the app is, so macOS knows each update as the krnld it already allowed, and naming the app in
# the login service it writes, so what macOS says of it is "KRNL OS" and not the name on the certificate.
#
#   krnl/tools/krnld-mac-check.sh KRNLD TEAM
set -euo pipefail

[ "$#" = 2 ] || { echo "usage: krnld-mac-check.sh KRNLD TEAM" >&2; exit 2; }
krnld=$1
team=$2
fail() { echo "::error::$krnld $1"; exit 1; }
[ -n "$team" ] || fail "cannot be checked without the expected Apple team (APPLE_TEAM_ID)"

codesign --verify --strict --verbose=2 "$krnld" || fail "has no signature codesign accepts"
signature=$(codesign -d --verbose=4 "$krnld" 2>&1)
field() { sed -n "s/^$1=//p" <<< "$signature" | head -n 1; }
[[ "$(field Authority)" = "Developer ID Application: "* ]] || fail "is not signed with a Developer ID"
[ "$(field TeamIdentifier)" = "$team" ] || fail "is signed by another team than APPLE_TEAM_ID"
# codesign's name for Contents/MacOS/krnld in the app. macOS knows a program by this and its team.
[ "$(field Identifier)" = krnld ] || fail "is signed as $(field Identifier), not krnld"
grep -q '^CodeDirectory .*flags=0x[0-9a-f]*([^)]*runtime' <<< "$signature" || fail "is signed without the hardened runtime"
[ -n "$(field Timestamp)" ] || fail "has no secure timestamp, so its signature would end with the certificate"

# The definition this krnld writes, in a home of its own. Its launchctl has no service and takes none, so
# nothing is installed on this Mac and krnld stops there, with the definition written.
home=$(mktemp -d /tmp/krnld-check.XXXXXX)
trap 'rm -rf "$home"' EXIT
mkdir "$home/bin"
cat > "$home/bin/launchctl" <<'EOF'
#!/bin/sh
case "$1 $2" in
  print\ */*/*) exit 113 ;;
  print\ *) exit 0 ;;
esac
echo "a check takes no service" >&2
exit 1
EOF
chmod +x "$home/bin/launchctl"
said=$(env -i HOME="$home" PATH="$home/bin:/usr/bin:/bin" "$krnld" service install --dir "$home/k" 2>&1) &&
  fail "installed a service with a launchctl that takes none"
plist="$home/Library/LaunchAgents/studio.krnl.krnld.plist"
[ -f "$plist" ] || fail "wrote no login service: $said"
app=$(plutil -extract AssociatedBundleIdentifiers.0 raw -o - "$plist" 2> /dev/null) || app=
[ "$app" = studio.krnl.os ] || fail "does not name the KRNL OS app in the login service it writes"
echo "$krnld is signed as krnld by the expected team, and its login service names the KRNL OS app."
