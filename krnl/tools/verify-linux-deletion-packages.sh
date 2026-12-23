#!/usr/bin/env bash
# Inspect built Linux payloads. This script does not install or start the app.
set -euo pipefail

if (( $# < 1 || $# > 2 )); then
  echo "Usage: $0 PACKAGE.deb [PACKAGE.AppImage]" >&2
  exit 2
fi

fail() {
  echo "$*" >&2
  exit 1
}

tools_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
name=studio.krnl.os.delete-local-data.policy
policy="$tools_dir/../crates/krnl-desktop/policy/$name"
deb_path="usr/share/polkit-1/actions/$name"
appimage_path="usr/share/krnl-os/polkit/$name"

# Read numeric ownership, and keep the archived spelling for the extraction.
member=$(dpkg-deb --fsys-tarfile "$1" | tar --numeric-owner -tvf - | awk -v path="$deb_path" '
  { member = $6; sub(/^\.\//, "", member) }
  member == path {
    count++
    if ($1 == "-rw-r--r--" && $2 == "0/0") valid = $6
  }
  END { if (count == 1 && valid != "") print valid; else exit 1 }
') || fail "Expected one regular, root-owned, mode-0644 policy at /$deb_path"
dpkg-deb --fsys-tarfile "$1" | tar -xOf - "$member" | cmp -s "$policy" - ||
  fail "The .deb policy differs from $policy"
dpkg-deb -f "$1" Depends | tr ',' '\n' | grep -Ex '[[:space:]]*polkitd[[:space:]]*' >/dev/null ||
  fail "The .deb must depend on polkitd"
echo "Verified .deb policy at /$deb_path"

if (( $# == 2 )); then
  image=$(realpath -- "$2")
  [[ -x "$image" ]] || fail "Make the verified AppImage executable before extracting it"
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  (
    cd "$scratch"
    "$image" --appimage-extract "$appimage_path" >/dev/null
    extracted="squashfs-root/$appimage_path"
    [[ -f "$extracted" && ! -L "$extracted" ]] || fail "Missing regular AppImage policy at /$appimage_path"
    cmp -s "$policy" "$extracted" || fail "The AppImage policy differs from $policy"
  )
  echo "Verified AppImage policy at /$appimage_path"
fi
