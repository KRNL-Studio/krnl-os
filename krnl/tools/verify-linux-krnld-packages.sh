#!/usr/bin/env bash
# Check that the .deb and the AppImage carry krnld beside the app, where the app looks for it
# (krnl-desktop local_runner.rs), and that it runs and is the release's version. It installs nothing.
set -euo pipefail

if (( $# != 2 )); then
  echo "Usage: $0 PACKAGE.deb PACKAGE.AppImage" >&2
  exit 2
fi

fail() {
  echo "$*" >&2
  exit 1
}

tools_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
version=$(sed -n 's/^version = "\(.*\)"$/\1/p' "$tools_dir/../Cargo.toml" | head -n 1)
[[ -n "$version" ]] || fail "No workspace version in krnl/Cargo.toml"
want="krnld $version"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

# One regular, executable, root-owned /usr/bin/krnld in the .deb, beside the app's own program.
deb=$(realpath -- "$1")
listing=$(dpkg-deb --fsys-tarfile "$deb" | tar --numeric-owner -tvf -)
krnld=$(awk '{ m = $6; sub(/^\.\//, "", m) } m == "usr/bin/krnld" && $1 ~ /^-rwxr-xr-x$/ && $2 == "0/0" { print $6 }' <<< "$listing")
[[ $(grep -c . <<< "$krnld") == 1 ]] || fail "Expected one regular, root-owned, mode-0755 /usr/bin/krnld in the .deb"
others=$(awk '{ m = $6; sub(/^\.\//, "", m) } m ~ /^usr\/bin\/[^\/]+$/ && m != "usr/bin/krnld" { print m }' <<< "$listing")
[[ $(grep -c . <<< "$others") == 1 ]] || fail "Expected the app's program beside krnld in /usr/bin: $others"
mkdir "$scratch/deb"
dpkg-deb --fsys-tarfile "$deb" | tar -xf - -C "$scratch/deb" "$krnld"
said=$("$scratch/deb/usr/bin/krnld" version)
[[ "$said" == "$want" ]] || fail "The .deb's krnld says \"$said\", not \"$want\""
echo "Verified the .deb's /usr/bin/krnld: $said"

image=$(realpath -- "$2")
[[ -x "$image" ]] || fail "Make the AppImage executable before checking it"
(
  cd "$scratch"
  "$image" --appimage-extract usr/bin/krnld >/dev/null
  extracted=squashfs-root/usr/bin/krnld
  [[ -f "$extracted" && ! -L "$extracted" && -x "$extracted" ]] || fail "Missing an executable krnld at /usr/bin/krnld in the AppImage"
  said=$("$extracted" version)
  [[ "$said" == "$want" ]] || fail "The AppImage's krnld says \"$said\", not \"$want\""
  echo "Verified the AppImage's /usr/bin/krnld: $said"
)
