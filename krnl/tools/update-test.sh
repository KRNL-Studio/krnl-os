#!/usr/bin/env bash
# The update test (KOB-190): an installed app updates itself from a release signed with its pinned
# key, and refuses the same release signed with any other key.
#
#   krnl/tools/update-test.sh build DIR    on the machine that builds (a Linux AppImage, or a Mac .app)
#   krnl/tools/update-test.sh run DIR      on a clean machine of the same kind, with DIR copied over
#
# `build` makes two keys and two versions of the app, 0.0.1 and 0.0.2, which differ from the
# packages people get only in that version number, the pinned key (the first key made here) and the
# release channel's address (a server on this machine's 127.0.0.1, over plain HTTP, which the test
# builds allow). 0.0.2 is signed as a release is, by `tauri build`, and signed again by hand with the
# other key. hub/dist-desktop must be built first.
#
# `run` installs 0.0.1 where a person would keep it (an AppImage in a folder of theirs, a .app in an
# Applications folder), serves a release channel from DIR/serve, and opens the app with
# krnl/tools/smoke.mjs --installed three times:
#   1. the channel offers 0.0.2 signed with the other key: the app says it refused it, and its files
#      are unchanged;
#   2. it offers 0.0.2 signed with the pinned key: the app installs it;
#   3. the app now starts as 0.0.2 and finds itself up to date.
# Pictures of each go to DIR/shots.
#
# On a Mac each launch reads its key from the login keychain, under the "default" profile. The test's
# 0.0.2 is signed ad hoc like 0.0.1, but each build's signature differs, so macOS would ask before
# letting 0.0.2 read the key 0.0.1 made, and on a runner no one answers. A .dmg signed with a Developer
# ID (GATE-APPLE) keeps one signature across versions and is not asked. So before step 3 the test
# deletes that key, if it made it, and never one it found there.
set -euo pipefail

usage() { echo "usage: update-test.sh build|run DIR" >&2; exit 2; }
[ $# -eq 2 ] || usage
step=$1
dir=$(mkdir -p "$2" && cd "$2" && pwd)
tools=$(cd "$(dirname "$0")" && pwd)
desktop="$tools/../crates/krnl-desktop"
port=8765
old=0.0.1
new=0.0.2

# On a Mac the build names its target, so it reuses what the .dmg's build compiled for this Mac.
case "$(uname -s)" in
  Linux)
    bundle=appimage
    platform=linux-x86_64
    package=app.AppImage
    target=() ;;
  Darwin)
    bundle=app
    arch=$(uname -m)
    [ "$arch" = arm64 ] && arch=aarch64
    platform=darwin-$arch
    package=app.tar.gz
    target=(--target "$arch-apple-darwin") ;;
  *) echo "the update test runs on Linux and macOS" >&2; exit 2 ;;
esac

tauri() { (cd "$desktop" && npx --yes "${TAURI_CLI:-@tauri-apps/cli@2.12.4}" "$@"); }

if [ "$step" = build ]; then
  target_dir=$(cd "$desktop" && cargo metadata --format-version 1 --no-deps | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).target_directory)')
  [ "$bundle" = app ] && target_dir="$target_dir/$arch-apple-darwin"
  mkdir -p "$dir/keys" "$dir/serve"
  tauri signer generate --ci -f -p '' -w "$dir/keys/pinned.key" > /dev/null
  tauri signer generate --ci -f -p '' -w "$dir/keys/other.key" > /dev/null
  pinned=$(cat "$dir/keys/pinned.key.pub")
  overlay() {
    printf '{"version":"%s","bundle":{"createUpdaterArtifacts":%s},"plugins":{"updater":{"pubkey":"%s","endpoints":["http://127.0.0.1:%s/latest.json"],"dangerousInsecureTransportProtocol":true}}}' \
      "$1" "$2" "$pinned" "$port" > "$dir/$1.json"
  }
  overlay "$old" false
  overlay "$new" true
  # The built bundle of a version: the AppImage, or the .app (with its .app.tar.gz beside it).
  built() {
    if [ "$bundle" = appimage ]; then
      ls "$target_dir"/release/bundle/appimage/*_"$1"_*.AppImage
    else
      ls -d "$target_dir"/release/bundle/macos/*.app
    fi
  }

  tauri build --ci --bundles "$bundle" "${target[@]}" --config "$dir/$old.json" -- --locked
  if [ "$bundle" = appimage ]; then
    cp "$(built "$old")" "$dir/old.AppImage"
  else
    app=$(built "$old")
    tar -czf "$dir/old.app.tar.gz" -C "$(dirname "$app")" "$(basename "$app")"
  fi

  TAURI_SIGNING_PRIVATE_KEY=$(cat "$dir/keys/pinned.key") TAURI_SIGNING_PRIVATE_KEY_PASSWORD='' \
    tauri build --ci --bundles "$bundle" "${target[@]}" --config "$dir/$new.json" -- --locked
  if [ "$bundle" = appimage ]; then
    update=$(built "$new")
  else
    update="$(built "$new").tar.gz"
  fi
  cp "$update" "$dir/serve/$package"
  cp "$update.sig" "$dir/pinned.sig"
  # The same bytes, signed for the same version by a key the app does not pin.
  cp "$update" "$dir/other-signed"
  tauri signer sign --private-key-path "$dir/keys/other.key" --password '' --app-version "$new" "$dir/other-signed" > /dev/null
  mv "$dir/other-signed.sig" "$dir/other.sig"
  rm "$dir/other-signed"
  # The private keys stay on this machine: `run` needs only the signatures.
  rm -r "$dir/keys"
  echo "built $old and $new for $platform in $dir"
  exit 0
fi

[ "$step" = run ] || usage
mkdir -p "$dir/shots" "$dir/installed"
# A release channel offering $new, signed by the key in $1.sig.
offer() {
  printf '{"version":"%s","notes":"The update test.","pub_date":"2026-11-06T00:00:00Z","platforms":{"%s":{"url":"http://127.0.0.1:%s/%s","signature":"%s"}}}' \
    "$new" "$platform" "$port" "$package" "$(cat "$dir/$1.sig")" > "$dir/serve/latest.json"
}
python3 -m http.server "$port" --bind 127.0.0.1 --directory "$dir/serve" > "$dir/server.log" 2>&1 &
server=$!
mac_key=(-s "KRNL OS" -a "database-key:default")
made_key=no
if [ "$bundle" = app ] && ! security find-generic-password "${mac_key[@]}" > /dev/null 2>&1; then
  made_key=yes
fi
forget_key() {
  if [ "$made_key" = yes ]; then security delete-generic-password "${mac_key[@]}" > /dev/null 2>&1 || true; fi
}
trap 'kill $server 2>/dev/null || true; forget_key' EXIT
for _ in $(seq 50); do
  curl -sf -o /dev/null "http://127.0.0.1:$port/" && break
  sleep 0.2
done

if [ "$bundle" = appimage ]; then
  bin="$dir/installed/KRNL OS.AppImage"
  cp "$dir/old.AppImage" "$bin"
  chmod +x "$bin"
  fingerprint() { sha256sum < "$bin"; }
  version() { echo "(AppImage)"; }
else
  tar -xzf "$dir/old.app.tar.gz" -C "$dir/installed"
  app=$(ls -d "$dir"/installed/*.app)
  bin="$app/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")"
  fingerprint() { (cd "$app" && find . -type f -print0 | sort -z | xargs -0 shasum -a 256 | shasum -a 256); }
  version() { /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist"; }
fi
opens() { node "$tools/smoke.mjs" --installed --bin "$bin" "$@"; }

echo "== 1. $new signed with another key: refused"
offer other
before=$(fingerprint)
opens --expect "update: this is KRNL OS $old" --expect "update: $new refused" --shot "$dir/shots/1-refused.png"
if [ "$(fingerprint)" != "$before" ]; then
  echo "the app changed although the update was refused" >&2
  exit 1
fi
echo "the installed app is unchanged: $(version)"

echo "== 2. $new signed with the pinned key: installed"
offer pinned
opens --expect "update: $new installed" --shot "$dir/shots/2-installed.png"
if [ "$(fingerprint)" = "$before" ]; then
  echo "the app says it installed $new, but its files are unchanged" >&2
  exit 1
fi
if [ "$bundle" = appimage ] && ! cmp -s "$bin" "$dir/serve/$package"; then
  echo "the installed AppImage is not the one the channel offered" >&2
  exit 1
fi
echo "the installed app changed: $(version)"

echo "== 3. it starts as $new, up to date"
if [ "$bundle" = app ]; then
  if [ "$made_key" = yes ]; then
    forget_key
    echo "deleted the key $old made: macOS would ask before letting $new, signed ad hoc, read it"
  else
    echo "this Mac had a KRNL OS key before the test, so macOS will ask whether $new may read it" >&2
  fi
fi
opens --expect "update: this is KRNL OS $new" --expect "update: up to date" --shot "$dir/shots/3-new.png"
echo "the update test passed"
