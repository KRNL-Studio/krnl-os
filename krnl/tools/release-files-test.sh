#!/usr/bin/env bash
# The release layout scripts' test (KOB-190): krnld-assets.mjs and release-assets.mjs lay out only
# what krnld and the installed app would take, and the manifests they write name each file and its
# signature as krnld and the app read them.
#
#   krnl/tools/release-files-test.sh DIR
#
# DIR is a folder the test makes its own subfolder in; nothing else in DIR is touched.
#
# It makes two keys with `tauri signer generate`, and stand-ins for a release's files (small files,
# not builds: the scripts check names, archives and signatures, never what a binary does), signs
# them as the release jobs do (`tauri signer sign --app-version`), and runs both scripts with
# --pubkey, the first key standing in for the pinned one:
#   1. krnld's four archives, each holding krnld, signed for the version: laid out, and krnld.json
#      names each platform's archive and signature;
#   2. each way krnld's update would refuse an archive, or could read it otherwise than this does,
#      or one is missing, refuses the whole layout and writes nothing: signed by the other key, for
#      another version, for no version, its bytes changed after signing, signed under another name,
#      holding a second file, holding no krnld, a pax header, a GNU tar, two gzip members, a bad tar
#      header checksum, a signature algorithm the updaters don't read, not gzipped; a platform
#      missing; another version's archive among them. And krnld-archive.mjs, which the release's
#      runs use, writes out the krnld it finds, runnable;
#   3. the desktop app's packages, laid out with app.json, and one signed for another version refused;
#   4. the install script krnld-assets.mjs writes (krnld-install.sh filled in), run on this machine from
#      the laid-out files: it installs krnld, checking the signature when minisign is there and the
#      SHA-256 alone when it is not, and refuses a changed archive or another key's signature without
#      touching the krnld already installed.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: release-files-test.sh DIR" >&2; exit 2; }
dir=$(mkdir -p "$1" && cd "$1" && pwd)
tools=$(cd "$(dirname "$0")" && pwd)
version=0.4.2
base="https://example.invalid/releases/download/krnld-v$version"
targets=(x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu aarch64-apple-darwin x86_64-apple-darwin)

tauri() { "$work/cli/node_modules/.bin/tauri" "$@"; }
sign() { # KEY VERSION FILE: as the release job signs (no VERSION: with no version at all)
  local v=(); [ -n "$2" ] && v=(--app-version "$2")
  tauri signer sign --private-key-path "$work/keys/$1.key" --password '' "${v[@]}" "$3" > /dev/null
}
failures=0
pass() { echo "ok    $1"; }
fail() { echo "FAIL  $1" >&2; failures=$((failures + 1)); }

work=$(mktemp -d "$dir/release-files.XXXXXX")
finish() {
  local status=$?
  if [ "$status" -eq 0 ]; then rm -rf "$work"
  else echo "release files test kept $work" >&2
  fi
}
trap finish EXIT
mkdir -p "$work/keys" "$work/good" "$work/cli"
# Installed once: this signs over 30 times, and npx would look the package up again each time.
npm install --prefix "$work/cli" --no-save --no-audit --no-fund --loglevel=error "${TAURI_CLI:-@tauri-apps/cli@2.12.4}" > /dev/null
tauri signer generate --ci -f -p '' -w "$work/keys/pinned.key" > /dev/null
tauri signer generate --ci -f -p '' -w "$work/keys/other.key" > /dev/null

# An archive as the release job packs it, from a folder holding these files (their text ending in $extra).
pack() { # ARCHIVE FILE...
  local stage; stage=$(mktemp -d "$work/stage.XXXX")
  for f in "${@:2}"; do mkdir -p "$stage/$(dirname "$f")"; printf '#!/bin/sh\necho "krnld %s"%s\n' "$version" "${extra:-}" > "$stage/$f"; chmod 755 "$stage/$f"; done
  (cd "$stage" && COPYFILE_DISABLE=1 tar --format=ustar -czf "$1" "${@:2}")
  rm -rf "$stage"
}
for t in "${targets[@]}"; do
  pack "$work/good/krnld-$version-$t.tar.gz" krnld
  sign pinned "$version" "$work/good/krnld-$version-$t.tar.gz"
done

assets() { node "$tools/krnld-assets.mjs" --version "$version" --base "$base" --out "$work/out" --pubkey "$work/keys/pinned.key.pub" "$@"; }

# 1. A release's archives.
if assets "$work/good" > "$work/assets.txt" 2>&1 \
  && node - "$work/out" "$base" "$version" <<'JS'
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
if (files.length !== 10) problems.push(`files ${files}`);
const script = readFileSync(`${out}/install.sh`, 'utf8');
const { createHash } = require('node:crypto');
for (const target of Object.values(want)) {
  const sum = createHash('sha256').update(readFileSync(`${out}/krnld-${version}-${target}.tar.gz`)).digest('hex');
  if (!script.includes(`target=${target} sum='${sum}'`)) problems.push(`install.sh does not pin ${target}'s SHA-256`);
}
if (/@[A-Za-z0-9_-]+@/.test(script)) problems.push('install.sh has a value left unfilled');
if (!script.includes(`VERSION='${version}'`) || !script.includes(`BASE='${base}'`)) problems.push('install.sh names another release');
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
JS
then pass "krnld's four archives are laid out, and krnld.json names each with its signature"
else cat "$work/assets.txt" >&2; fail "krnld's four archives are laid out"
fi

if node "$tools/krnld-archive.mjs" "$work/good/krnld-$version-aarch64-apple-darwin.tar.gz" "$work/unpacked-krnld" > "$work/archive.txt" 2>&1 \
  && printf '#!/bin/sh\necho "krnld %s"\n' "$version" | cmp -s - "$work/unpacked-krnld" \
  && [ -x "$work/unpacked-krnld" ]; then pass "krnld-archive.mjs writes the stand-in's content and makes it executable"
else cat "$work/archive.txt" >&2; fail "krnld-archive.mjs writes the stand-in and makes it executable"
fi

# 2. Each refusal: the archives with one change, and what the refusal must say.
refused() { # WHAT SAYS SETUP...
  local what=$1 says=$2
  rm -rf "$work/case" "$work/out"; cp -R "$work/good" "$work/case"
  local a="$work/case/krnld-$version-aarch64-apple-darwin.tar.gz"
  (A=$a; eval "$3")
  if assets "$work/case" > "$work/refused.txt" 2>&1; then fail "$what: laid out"
  elif ! grep -qF -- "$says" "$work/refused.txt"; then fail "$what: said $(cat "$work/refused.txt")"
  elif [ -e "$work/out" ]; then fail "$what: wrote $work/out"
  else pass "$what: $(head -1 "$work/refused.txt")"
  fi
}
refused "signed by another key" "not the pinned" 'sign other "$version" "$A"'
refused "signed for another version" "is signed for version 0.4.1, not $version" 'sign pinned 0.4.1 "$A"'
refused "signed for no version" "is signed for version none" 'sign pinned "" "$A"'
refused "changed after signing" "signature does not match its bytes" 'extra=" # changed" pack "$A" krnld'
refused "signed under another name" "signature is for" 'cp "$A" "$A.tmp" && mv "$A.tmp" "$A.x" && sign pinned "$version" "$A.x" && mv "$A.x" "$A" && mv "$A.x.sig" "$A.sig"'
refused "holding a second file" "holds extra: krnld's update takes an archive holding krnld alone" 'pack "$A" krnld extra && sign pinned "$version" "$A"'
refused "holding no krnld" "holds bin/krnld" 'pack "$A" bin/krnld && sign pinned "$version" "$A"'
refused "a pax header" "has a pax header" 'stage=$(mktemp -d "$work/stage.XXXX"); printf krnld > "$stage/krnld"; tar --format=pax --pax-option=comment=x -czf "$A" -C "$stage" krnld && sign pinned "$version" "$A"'
refused "a GNU tar" "is not a POSIX tar" 'stage=$(mktemp -d "$work/stage.XXXX"); printf krnld > "$stage/krnld"; tar --format=gnu -czf "$A" -C "$stage" krnld && sign pinned "$version" "$A"'
refused "two gzip members" "more than one gzip member" 'printf x | gzip -c >> "$A" && sign pinned "$version" "$A"'
refused "a bad header checksum" "checksum" 'gzip -dc "$A" > "$work/header.tar" && printf x | dd of="$work/header.tar" bs=1 seek=136 count=1 conv=notrunc status=none && gzip -n -c "$work/header.tar" > "$A" && sign pinned "$version" "$A"'
refused "an algorithm the updaters do not read" "which the updaters do not read" 'node -e '\''
  const fs = require("node:fs");
  const file = process.argv[1];
  const lines = Buffer.from(fs.readFileSync(file, "utf8").trim(), "base64").toString("utf8").split("\n");
  const sig = Buffer.from(lines[1], "base64");
  sig.write("XX");
  lines[1] = sig.toString("base64");
  fs.writeFileSync(file, Buffer.from(lines.join("\n")).toString("base64"));
'\'' "$A.sig"'
refused "not gzipped" "is not gzipped" 'printf "krnld" > "$A" && sign pinned "$version" "$A"'
refused "a platform missing" "expected one krnld-$version-aarch64-apple-darwin.tar.gz, found 0" 'rm "$A" "$A.sig"'
refused "another version among them" "not a krnld $version archive" 'cp "$A" "$work/case/krnld-0.4.1-aarch64-apple-darwin.tar.gz"'

# 3. The desktop app's packages (release-assets.mjs, the same signature check).
mkdir -p "$work/app"
printf deb > "$work/app/KRNL OS_${version}_amd64.deb"
printf appimage > "$work/app/KRNL OS_${version}_amd64.AppImage"
printf app > "$work/app/KRNL OS.app.tar.gz"
printf dmg > "$work/app/KRNL OS_${version}_universal.dmg"
for f in "$work/app/KRNL OS_${version}_amd64.deb" "$work/app/KRNL OS_${version}_amd64.AppImage" "$work/app/KRNL OS.app.tar.gz"; do sign pinned "$version" "$f"; done
app_assets() { node "$tools/release-assets.mjs" --version "$version" --base "$base" --out "$work/out" --pubkey "$work/keys/pinned.key.pub" "$work/app"; }
rm -rf "$work/out"
if app_assets > "$work/app-assets.txt" 2>&1 && node -e '
  const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const keys = Object.keys(m.platforms).sort().join();
  if (m.version !== process.argv[2] || keys !== "darwin-aarch64,darwin-aarch64-app,darwin-x86_64,darwin-x86_64-app,linux-x86_64,linux-x86_64-appimage,linux-x86_64-deb") { console.error(keys); process.exit(1); }
' "$work/out/app.json" "$version"; then pass "the app's packages are laid out, and app.json names each update package"
else cat "$work/app-assets.txt" >&2; fail "the app's packages are laid out"
fi
sign pinned 0.4.1 "$work/app/KRNL OS_${version}_amd64.AppImage"
rm -rf "$work/out"
if app_assets > "$work/app-refused.txt" 2>&1; then fail "an app package signed for another version: laid out"
elif grep -qF "is signed for version 0.4.1, not $version" "$work/app-refused.txt" && [ ! -e "$work/out" ]; then pass "an app package signed for another version: $(cat "$work/app-refused.txt")"
else fail "an app package signed for another version: said $(cat "$work/app-refused.txt")"
fi

# 4. The install script, from krnld's laid-out files, on this machine (Linux or a Mac, either arch).
rm -rf "$work/out"
assets "$work/good" > /dev/null
install_krnld() { # FROM [PATH]: install from FROM, with FROM's own install.sh, into $work/bin, the script read
  # from stdin as `curl | sh` does, with what it says in $work/install.txt
  KRNLD_INSTALL_FROM=$1 KRNLD_INSTALL_DIR="$work/bin" PATH=${2:-$PATH} sh < "$1/install.sh" > "$work/install.txt" 2>&1
}
# A PATH with this machine's tools but no minisign, taken from the system folders rather than PATH,
# which can hold wrappers.
mkdir -p "$work/no-minisign"
for t in sh uname mktemp rm cp mv mkdir chmod cut tar gzip sed tr grep cat base64 sha256sum shasum openssl; do
  for d in /usr/local/bin /opt/homebrew/bin /usr/bin /bin; do
    if [ -x "$d/$t" ]; then ln -sf "$d/$t" "$work/no-minisign/$t"; break; fi
  done
done
if command -v minisign > /dev/null 2>&1; then
  if install_krnld "$work/out" && grep -qF "signed by KRNL's release key for $version" "$work/install.txt" \
    && [ "$("$work/bin/krnld" version)" = "krnld $version" ]; then pass "install.sh installs krnld, its SHA-256 and signature checked"
  else cat "$work/install.txt" >&2; fail "install.sh installs krnld with minisign"
  fi
  cp -R "$work/out" "$work/other-signed"
  for f in "$work/other-signed"/*.tar.gz; do sign other "$version" "$f"; done
  printf 'old krnld' > "$work/bin/krnld"
  if install_krnld "$work/other-signed"; then fail "install.sh with another key's signature: installed"
  elif grep -qF "is not signed by KRNL's release key" "$work/install.txt" && [ "$(cat "$work/bin/krnld")" = 'old krnld' ]; then pass "install.sh refuses another key's signature and leaves the installed krnld"
  else cat "$work/install.txt" >&2; fail "install.sh with another key's signature"
  fi
  cp -R "$work/out" "$work/other-version"
  for f in "$work/other-version"/*.tar.gz; do sign pinned 0.4.1 "$f"; done
  if install_krnld "$work/other-version"; then fail "install.sh with a signature for another version: installed"
  elif grep -qF "signature is not for" "$work/install.txt"; then pass "install.sh refuses a signature for another version"
  else cat "$work/install.txt" >&2; fail "install.sh with a signature for another version"
  fi
elif [ -n "${CI:-}" ]; then
  fail "install.sh's signature check: minisign is not installed, and CI must run it (krnld-release.yml installs it)"
else
  echo "skip  install.sh's signature check: minisign is not installed here"
fi
rm -rf "${work:?}/bin"
if install_krnld "$work/out" "$work/no-minisign" && grep -qF "Checked: SHA-256 (install minisign" "$work/install.txt" \
  && [ "$("$work/bin/krnld" version)" = "krnld $version" ]; then pass "install.sh without minisign installs krnld, its SHA-256 checked"
else cat "$work/install.txt" >&2; fail "install.sh without minisign"
fi
cp -R "$work/out" "$work/changed"
for f in "$work/changed"/*.tar.gz; do extra=" # changed" pack "$f" krnld; done
printf 'old krnld' > "$work/bin/krnld"
if install_krnld "$work/changed" "$work/no-minisign"; then fail "install.sh with a changed archive: installed"
elif grep -qF "is not the file this release published" "$work/install.txt" && [ "$(cat "$work/bin/krnld")" = 'old krnld' ]; then pass "install.sh refuses a changed archive and leaves the installed krnld"
else cat "$work/install.txt" >&2; fail "install.sh with a changed archive"
fi

# krnld is run, to check its version, from the folder it goes in: never from the temporary folder,
# which many Linux servers mount noexec. One that will not run is not left there, and the krnld
# already installed stays.
mkdir -p "$work/where" "$work/tmp"
for t in "${targets[@]}"; do
  extra="; echo \"\$0\" >> '$work/ran-from'" pack "$work/where/krnld-$version-$t.tar.gz" krnld
  sign pinned "$version" "$work/where/krnld-$version-$t.tar.gz"
done
rm -rf "${work:?}/out" "${work:?}/bin"
assets "$work/where" > /dev/null && mv "$work/out" "$work/where-out"
if TMPDIR="$work/tmp" install_krnld "$work/where-out" "$work/no-minisign" && ran=$(head -n 1 "$work/ran-from") &&
  [ "$(dirname "$ran")" = "$work/bin" ] && [ "$(ls -A "$work/bin")" = krnld ]; then pass "install.sh runs krnld from the folder it goes in, not TMPDIR"
else cat "$work/install.txt" "$work/ran-from" >&2 2> /dev/null || true; fail "install.sh runs krnld from the folder it goes in (it ran ${ran:-nothing})"
fi
mkdir -p "$work/broken"
for t in "${targets[@]}"; do
  extra="; exit 3" pack "$work/broken/krnld-$version-$t.tar.gz" krnld
  sign pinned "$version" "$work/broken/krnld-$version-$t.tar.gz"
done
rm -rf "$work/out"
assets "$work/broken" > /dev/null && mv "$work/out" "$work/broken-out"
printf 'old krnld' > "$work/bin/krnld"
if install_krnld "$work/broken-out" "$work/no-minisign"; then fail "install.sh with a krnld that will not run: installed"
elif grep -qF "would not run" "$work/install.txt" && [ "$(cat "$work/bin/krnld")" = 'old krnld' ] && [ "$(ls -A "$work/bin")" = krnld ]; then
  pass "install.sh refuses a krnld that will not run, leaves nothing of it and keeps the installed krnld"
else cat "$work/install.txt" >&2; ls -A "$work/bin" >&2; fail "install.sh with a krnld that will not run"
fi

[ "$failures" = 0 ] || { echo "$failures failed" >&2; exit 1; }
pass "the release files test passed"
