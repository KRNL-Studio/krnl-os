#!/usr/bin/env bash
# The release layout scripts' test (KOB-190): krnld-assets.mjs and release-assets.mjs lay out only
# what krnld and the installed app would take, and the manifests they write name each file and its
# signature as krnld and the app read them.
#
#   krnl/tools/release-files-test.sh DIR
#
# It makes two keys with `tauri signer generate`, and stand-ins for a release's files (small files,
# not builds: the scripts check names, archives and signatures, never what a binary does), signs
# them as the release jobs do (`tauri signer sign --app-version`), and runs both scripts with
# --pubkey, the first key standing in for the pinned one:
#   1. krnld's four archives, each holding krnld, signed for the version: laid out, and krnld.json
#      names each platform's archive and signature;
#   2. each way krnld's update would refuse an archive, or one is missing, refuses the whole layout
#      and writes nothing: signed by the other key, for another version, for no version, its bytes
#      changed after signing, signed under another name, holding a second file, holding no krnld,
#      not gzipped; a platform missing; another version's archive among them;
#   3. the desktop app's packages, laid out with app.json, and one signed for another version refused.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: release-files-test.sh DIR" >&2; exit 2; }
dir=$(mkdir -p "$1" && cd "$1" && pwd)
tools=$(cd "$(dirname "$0")" && pwd)
version=0.4.2
base="https://example.invalid/releases/download/krnld-v$version"
targets=(x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu aarch64-apple-darwin x86_64-apple-darwin)

tauri() { npx --yes "${TAURI_CLI:-@tauri-apps/cli@2.12.4}" "$@"; }
sign() { # KEY VERSION FILE: as the release job signs (no VERSION: with no version at all)
  local v=(); [ -n "$2" ] && v=(--app-version "$2")
  tauri signer sign --private-key-path "$dir/keys/$1.key" --password '' "${v[@]}" "$3" > /dev/null
}
failures=0
pass() { echo "ok    $1"; }
fail() { echo "FAIL  $1" >&2; failures=$((failures + 1)); }

rm -rf "$dir/keys" "$dir/good" "$dir/case" "$dir/out" "$dir/app"
mkdir -p "$dir/keys" "$dir/good"
tauri signer generate --ci -f -p '' -w "$dir/keys/pinned.key" > /dev/null
tauri signer generate --ci -f -p '' -w "$dir/keys/other.key" > /dev/null

# An archive as the release job packs it, from a folder holding these files (their text ending in $extra).
pack() { # ARCHIVE FILE...
  local stage; stage=$(mktemp -d "$dir/stage.XXXX")
  for f in "${@:2}"; do mkdir -p "$stage/$(dirname "$f")"; printf '#!/bin/sh\necho "krnld %s"%s\n' "$version" "${extra:-}" > "$stage/$f"; chmod 755 "$stage/$f"; done
  (cd "$stage" && COPYFILE_DISABLE=1 tar -czf "$1" "${@:2}")
  rm -rf "$stage"
}
for t in "${targets[@]}"; do
  pack "$dir/good/krnld-$version-$t.tar.gz" krnld
  sign pinned "$version" "$dir/good/krnld-$version-$t.tar.gz"
done

assets() { node "$tools/krnld-assets.mjs" --version "$version" --base "$base" --out "$dir/out" --pubkey "$dir/keys/pinned.key.pub" "$@"; }

# 1. A release's archives.
if assets "$dir/good" > "$dir/assets.txt" 2>&1 \
  && node - "$dir/out" "$base" "$version" <<'JS'
const { readFileSync, readdirSync } = require('node:fs');
const [out, base, version] = process.argv.slice(2);
const m = JSON.parse(readFileSync(`${out}/krnld.json`, 'utf8'));
const want = { 'linux-x86_64': 'x86_64-unknown-linux-gnu', 'linux-aarch64': 'aarch64-unknown-linux-gnu', 'darwin-aarch64': 'aarch64-apple-darwin', 'darwin-x86_64': 'x86_64-apple-darwin' };
const problems = [];
if (m.version !== version) problems.push(`version ${m.version}`);
if (Object.keys(m.platforms).sort().join() !== Object.keys(want).sort().join()) problems.push(`platforms ${Object.keys(m.platforms)}`);
for (const [platform, target] of Object.entries(want)) {
  const name = `krnld-${version}-${target}.tar.gz`;
  const p = m.platforms[platform] ?? {};
  if (p.url !== `${base}/${name}`) problems.push(`${platform} url ${p.url}`);
  if (p.signature !== readFileSync(`${out}/${name}.sig`, 'utf8')) problems.push(`${platform} signature`);
  if (!readFileSync(`${out}/${name}`).length) problems.push(`${name} missing`);
}
const files = readdirSync(out).sort();
if (files.length !== 9) problems.push(`files ${files}`);
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
JS
then pass "krnld's four archives are laid out, and krnld.json names each with its signature"
else cat "$dir/assets.txt" >&2; fail "krnld's four archives are laid out"
fi

# 2. Each refusal: the archives with one change, and what the refusal must say.
refused() { # WHAT SAYS SETUP...
  local what=$1 says=$2
  rm -rf "$dir/case" "$dir/out"; cp -R "$dir/good" "$dir/case"
  local a="$dir/case/krnld-$version-aarch64-apple-darwin.tar.gz"
  (A=$a; eval "$3")
  if assets "$dir/case" > "$dir/refused.txt" 2>&1; then fail "$what: laid out"
  elif ! grep -qF -- "$says" "$dir/refused.txt"; then fail "$what: said $(cat "$dir/refused.txt")"
  elif [ -e "$dir/out" ]; then fail "$what: wrote $dir/out"
  else pass "$what: $(head -1 "$dir/refused.txt")"
  fi
}
refused "signed by another key" "not the pinned" 'sign other "$version" "$A"'
refused "signed for another version" "is signed for version 0.4.1, not $version" 'sign pinned 0.4.1 "$A"'
refused "signed for no version" "is signed for version none" 'sign pinned "" "$A"'
refused "changed after signing" "signature does not match its bytes" 'extra=" # changed" pack "$A" krnld'
refused "signed under another name" "signature is for" 'cp "$A" "$A.tmp" && mv "$A.tmp" "$A.x" && sign pinned "$version" "$A.x" && mv "$A.x" "$A" && mv "$A.x.sig" "$A.sig"'
refused "holding a second file" "holds extra: krnld's update takes an archive holding krnld alone" 'pack "$A" krnld extra && sign pinned "$version" "$A"'
refused "holding no krnld" "holds bin/krnld" 'pack "$A" bin/krnld && sign pinned "$version" "$A"'
refused "not gzipped" "is not gzipped" 'printf "krnld" > "$A" && sign pinned "$version" "$A"'
refused "a platform missing" "expected one krnld-$version-aarch64-apple-darwin.tar.gz, found 0" 'rm "$A" "$A.sig"'
refused "another version among them" "not a krnld $version archive" 'cp "$A" "$dir/case/krnld-0.4.1-aarch64-apple-darwin.tar.gz"'

# 3. The desktop app's packages (release-assets.mjs, the same signature check).
mkdir -p "$dir/app"
printf deb > "$dir/app/KRNL OS_${version}_amd64.deb"
printf appimage > "$dir/app/KRNL OS_${version}_amd64.AppImage"
printf app > "$dir/app/KRNL OS.app.tar.gz"
printf dmg > "$dir/app/KRNL OS_${version}_universal.dmg"
for f in "$dir/app/KRNL OS_${version}_amd64.deb" "$dir/app/KRNL OS_${version}_amd64.AppImage" "$dir/app/KRNL OS.app.tar.gz"; do sign pinned "$version" "$f"; done
app_assets() { node "$tools/release-assets.mjs" --version "$version" --base "$base" --out "$dir/out" --pubkey "$dir/keys/pinned.key.pub" "$dir/app"; }
rm -rf "$dir/out"
if app_assets > "$dir/app-assets.txt" 2>&1 && node -e '
  const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const keys = Object.keys(m.platforms).sort().join();
  if (m.version !== process.argv[2] || keys !== "darwin-aarch64,darwin-aarch64-app,darwin-x86_64,darwin-x86_64-app,linux-x86_64,linux-x86_64-appimage,linux-x86_64-deb") { console.error(keys); process.exit(1); }
' "$dir/out/app.json" "$version"; then pass "the app's packages are laid out, and app.json names each update package"
else cat "$dir/app-assets.txt" >&2; fail "the app's packages are laid out"
fi
sign pinned 0.4.1 "$dir/app/KRNL OS_${version}_amd64.AppImage"
rm -rf "$dir/out"
if app_assets > "$dir/app-refused.txt" 2>&1; then fail "an app package signed for another version: laid out"
elif grep -qF "is signed for version 0.4.1, not $version" "$dir/app-refused.txt" && [ ! -e "$dir/out" ]; then pass "an app package signed for another version: $(cat "$dir/app-refused.txt")"
else fail "an app package signed for another version: said $(cat "$dir/app-refused.txt")"
fi

[ "$failures" = 0 ] || { echo "$failures failed" >&2; exit 1; }
echo "the release files test passed"
