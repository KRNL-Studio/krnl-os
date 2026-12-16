#!/usr/bin/env bash
# Builds the pinned osslsigncode, which windows-sign.sh signs Windows programs with, into PREFIX/bin.
#
#   krnl/tools/osslsigncode-install.sh PREFIX
#
# Ubuntu 24.04's own osslsigncode (2.8) crashes when it signs through OpenSSL's PKCS#11 engine (in
# libp11's RSA_sign), which is how windows-sign.sh reaches the key. 2.16 signs and time-stamps through
# the same engine. So the release and the pull request test build 2.16 from its source release, whose
# SHA-256 is checked before anything in it is read. It needs cmake, a C compiler and the OpenSSL and
# zlib headers (cmake build-essential libssl-dev zlib1g-dev).
#
# A PREFIX that already holds this build is left as it is, so a cached PREFIX is not built again.
# PREFIX/source-sha256 records the source it was built from.
set -euo pipefail

version=2.16
sha256=ed22d02c600db04d3559c4c5dd2834c31e6acbbdebcadd34dca40806f8abf62c
url="https://github.com/mtrojnar/osslsigncode/releases/download/$version/osslsigncode-$version.tar.gz"

prefix=${1:?usage: osslsigncode-install.sh PREFIX}
mkdir -p "$prefix"
prefix=$(cd "$prefix" && pwd)
built() {
  [ -x "$prefix/bin/osslsigncode" ] && [ "$(cat "$prefix/source-sha256" 2> /dev/null)" = "$sha256" ] || return 1
  local said
  said=$("$prefix/bin/osslsigncode" --version 2> /dev/null) || return 1
  [[ "$said" == "osslsigncode $version,"* ]]
}
if built; then
  echo "osslsigncode $version is already in $prefix/bin"
  exit 0
fi
for cmd in cmake cc curl sha256sum tar; do
  command -v "$cmd" > /dev/null || { echo "osslsigncode-install: $cmd is not installed" >&2; exit 1; }
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl --proto '=https' --tlsv1.2 -fsSL --retry 3 -o "$work/source.tar.gz" "$url"
echo "$sha256  $work/source.tar.gz" | sha256sum -c --quiet - ||
  { echo "osslsigncode-install: the source of osslsigncode $version is not the one pinned here" >&2; exit 1; }
tar -xzf "$work/source.tar.gz" -C "$work"
# Only the program is kept: nothing is installed outside PREFIX (no shell completion, no docs).
cmake -S "$work/osslsigncode-$version" -B "$work/build" -DCMAKE_BUILD_TYPE=Release \
  -DBASH_COMPLETION_USER_DIR="$work/unused" > "$work/configure.log" ||
  { cat "$work/configure.log" >&2; exit 1; }
cmake --build "$work/build" --parallel "$(nproc 2> /dev/null || echo 2)" --target osslsigncode > "$work/build.log" ||
  { tail -n 40 "$work/build.log" >&2; exit 1; }
# Only this program and its note are replaced: PREFIX may hold others.
rm -f "$prefix/source-sha256"
mkdir -p "$prefix/bin"
install -m 755 "$work/build/osslsigncode" "$prefix/bin/osslsigncode.new"
mv -f "$prefix/bin/osslsigncode.new" "$prefix/bin/osslsigncode"
echo "$sha256" > "$prefix/source-sha256"
built || { echo "osslsigncode-install: the build in $prefix does not report version $version" >&2; exit 1; }
echo "osslsigncode $version built into $prefix/bin"
