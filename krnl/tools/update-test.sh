#!/usr/bin/env bash
# The update test (KOB-190): an installed app updates itself from a release signed with its pinned
# key, and refuses the same release signed with any other key.
#
#   krnl/tools/update-test.sh build DIR    on the machine that builds (a Linux AppImage, or a Mac .app)
#   krnl/tools/update-test.sh run DIR      on a clean machine of the same kind, with DIR copied over
#
#   krnl/tools/update-test.sh build-live DIR          the same, against the real release channel:
#   krnl/tools/update-test.sh live DIR X.Y.Z          see the end of this comment
#
# `build` makes two keys and two versions of the app, 0.0.1 and 0.0.2, which differ from the
# packages people get only in that version number, the pinned key (the first key made here) and the
# release channel's address (a server on this machine's 127.0.0.1, over plain HTTP, which the test
# builds allow). 0.0.2 is signed as a release is, by `tauri build`, and signed again by hand with the
# other key. hub/dist-desktop must be built first.
#
# `run` installs 0.0.1 where a person would keep it (an AppImage in a folder of theirs, a .app in an
# Applications folder), serves a release channel from DIR/serve, and opens the app with
# krnl/tools/smoke.mjs --installed:
#   1. the channel offers 0.0.2, but the package is 0.0.1's, signed with the pinned key for 0.0.1 as a
#      real release of it would be: the app refuses it, and its files are unchanged;
#   2. it offers 0.0.2 signed with the pinned key but for no version: refused, and unchanged (this
#      one fails if `requireSignedVersion` is off, which step 1 alone would not show);
#   3. it offers 0.0.2 signed with the other key: refused, and unchanged;
#   4. it offers 0.0.2 signed with the pinned key: the app installs it;
#   5. the app now starts as 0.0.2 and finds itself up to date.
# Pictures of each go to DIR/shots.
#
# On a Mac each launch reads its key from the login keychain, under the "default" profile. The test's
# 0.0.2 is signed ad hoc like 0.0.1, but each build's signature differs, so macOS would ask before
# letting 0.0.2 read the key 0.0.1 made, and on a runner no one answers. A .dmg signed with a Developer
# ID (GATE-APPLE) keeps one signature across versions and is not asked. So before step 5 the test
# deletes that key, if it made it, and never one it found there. That entry is the one any KRNL OS app
# on the Mac uses too, so on a Mac `run` runs only on a CI runner with no other KRNL OS on it: a
# GitHub-hosted runner (a new machine for each job), or another CI Mac the workflow vouches for with
# UPDATE_TEST_CI_MAC=1 (Blacksmith's), where the login keychain must hold no KRNL OS entry at the start.
#
# `build-live` builds 0.0.1 alone, as people get it but for that version: the key pinned in
# tauri.conf.json and its release channel, updates/app.json on KRNL-Studio/krnl-os-releases'
# main branch. `live` installs it as `run` does and opens it: it must install X.Y.Z, the release the
# channel offers now (on Linux, the very AppImage app.json names), and then start as X.Y.Z, up to
# date. The release workflow runs it once a tag's release is published.
set -euo pipefail

usage() { echo "usage: update-test.sh build|run|build-live DIR, or update-test.sh live DIR X.Y.Z" >&2; exit 2; }
[ $# -ge 2 ] || usage
step=$1
if [ "$step" = live ]; then
  [ $# -eq 3 ] && [[ "$3" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
  want=$3
else
  [ $# -eq 2 ] || usage
fi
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
    old_package=old.AppImage
    target=() ;;
  Darwin)
    bundle=app
    arch=$(uname -m)
    [ "$arch" = arm64 ] && arch=aarch64
    platform=darwin-$arch
    package=app.tar.gz
    old_package=old.app.tar.gz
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
    printf '{"version":"%s","bundle":{"createUpdaterArtifacts":%s},"plugins":{"updater":{"pubkey":"%s","endpoints":["http://127.0.0.1:%s/app.json"],"dangerousInsecureTransportProtocol":true}}}' \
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
  # $old's own package, signed with the pinned key for $old: a real old release, to pass off as $new.
  cp "$dir/$old_package" "$dir/replay-$package"
  tauri signer sign --private-key-path "$dir/keys/pinned.key" --password '' --app-version "$old" "$dir/replay-$package" > /dev/null
  mv "$dir/replay-$package.sig" "$dir/replay.sig"
  rm "$dir/replay-$package"
  # $new's package signed with the pinned key, but for no version.
  cp "$update" "$dir/unversioned-signed"
  tauri signer sign --private-key-path "$dir/keys/pinned.key" --password '' "$dir/unversioned-signed" > /dev/null
  mv "$dir/unversioned-signed.sig" "$dir/unversioned.sig"
  rm "$dir/unversioned-signed"
  # The private keys and build overlays stay on this machine.
  rm -r "$dir/keys"
  rm "$dir/$old.json" "$dir/$new.json"
  echo "built $old and $new for $platform in $dir"
  exit 0
fi

if [ "$step" = build-live ]; then
  target_dir=$(cd "$desktop" && cargo metadata --format-version 1 --no-deps | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).target_directory)')
  [ "$bundle" = app ] && target_dir="$target_dir/$arch-apple-darwin"
  # Only the version differs from the packages people get.
  tauri build --ci --bundles "$bundle" "${target[@]}" --config "{\"version\":\"$old\",\"bundle\":{\"createUpdaterArtifacts\":false}}" -- --locked
  mkdir -p "$dir"
  if [ "$bundle" = appimage ]; then
    cp "$(ls "$target_dir"/release/bundle/appimage/*_"$old"_*.AppImage)" "$dir/old.AppImage"
  else
    app=$(ls -d "$target_dir"/release/bundle/macos/*.app)
    tar -czf "$dir/old.app.tar.gz" -C "$(dirname "$app")" "$(basename "$app")"
  fi
  echo "built $old for $platform, on the real release channel, in $dir"
  exit 0
fi

[ "$step" = run ] || [ "$step" = live ] || usage
if [ "$bundle" = app ] && [ "${RUNNER_ENVIRONMENT:-}" != github-hosted ]; then
  if [ "${UPDATE_TEST_CI_MAC:-}" != 1 ] || [ "${CI:-}" != true ]; then
    echo "on a Mac the update test opens the app with the login keychain's KRNL OS entry, which any KRNL OS app here uses too: it runs only on a GitHub-hosted runner, or a CI Mac its workflow vouches for (UPDATE_TEST_CI_MAC=1)" >&2
    exit 2
  fi
  if security find-generic-password -s "KRNL OS" >/dev/null 2>&1; then
    echo "this Mac's login keychain already holds a KRNL OS entry, so another KRNL OS has run here: the update test runs only on a Mac with none" >&2
    exit 2
  fi
fi
mkdir -p "$dir/shots" "$dir/installed"
# A release channel offering $new: the package in DIR/serve named by $2 ($package unless given), with
# the signature in DIR/$1.sig.
offer() {
  printf '{"version":"%s","notes":"The update test.","pub_date":"2026-11-06T00:00:00Z","platforms":{"%s":{"url":"http://127.0.0.1:%s/%s","signature":"%s"}}}' \
    "$new" "$platform" "$port" "${2:-$package}" "$(cat "$dir/$1.sig")" > "$dir/serve/app.json"
}
server=
if [ "$step" = run ]; then
  # Serve the same old package used for the install. Upload it only once.
  cp "$dir/$old_package" "$dir/serve/replay-$package"
  python3 -m http.server "$port" --bind 127.0.0.1 --directory "$dir/serve" > "$dir/server.log" 2>&1 &
  server=$!
fi
mac_key=(-s "KRNL OS" -a "database-key:default")
made_key=no
if [ "$bundle" = app ] && ! security find-generic-password "${mac_key[@]}" > /dev/null 2>&1; then
  made_key=yes
fi
forget_key() {
  if [ "$made_key" = yes ]; then security delete-generic-password "${mac_key[@]}" > /dev/null 2>&1 || true; fi
}
trap '[ -z "$server" ] || kill $server 2>/dev/null || true; forget_key' EXIT
for _ in $(seq 50); do
  [ -n "$server" ] || break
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

before=$(fingerprint)
unchanged() {
  if [ "$(fingerprint)" != "$before" ]; then
    echo "the app changed although the update was refused" >&2
    exit 1
  fi
  echo "the installed app is unchanged: $(version)"
}

if [ "$step" = live ]; then
  channel=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).plugins.updater.endpoints[0])' "$desktop/tauri.conf.json")
  echo "== 1. $old installs $want from $channel"
  # The update is a real download, of the whole package.
  opens --timeout 600 --expect "update: this is KRNL OS $old" --expect "update: $want installed" --shot "$dir/shots/1-installed.png"
  if [ "$(fingerprint)" = "$before" ]; then
    echo "the app says it installed $want, but its files are unchanged" >&2
    exit 1
  fi
  if [ "$bundle" = appimage ]; then
    url=$(curl -fsSL "$channel" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).platforms[process.argv[1]].url)' "$platform")
    curl -fsSL -o "$dir/released.AppImage" "$url"
    cmp "$bin" "$dir/released.AppImage" || { echo "the installed AppImage is not $url" >&2; exit 1; }
    echo "the installed AppImage is $url"
  elif [ "$(version)" != "$want" ]; then
    echo "the installed app is $(version), not $want" >&2
    exit 1
  fi
  echo "the installed app changed: $(version)"
  echo "== 2. it starts as $want, up to date"
  if [ "$bundle" = app ] && [ "$made_key" = yes ]; then
    # A release is signed with the Developer ID and $old ad hoc, so macOS would ask before letting
    # $want read the key $old made, as in `run`.
    forget_key
    echo "deleted the key $old made"
  fi
  opens --expect "update: this is KRNL OS $want" --expect "update: up to date" --shot "$dir/shots/2-new.png"
  echo "the live update test passed: $old updated itself to $want from $channel"
  exit 0
fi

echo "== 1. $old's own package, signed for $old, offered as $new: refused"
offer replay "replay-$package"
opens --expect "update: this is KRNL OS $old" --expect "update: $new refused" --shot "$dir/shots/1-replayed.png"
unchanged

echo "== 2. $new signed with the pinned key for no version: refused"
offer unversioned
opens --expect "update: this is KRNL OS $old" --expect "update: $new refused" --shot "$dir/shots/2-unversioned.png"
unchanged

echo "== 3. $new signed with another key: refused"
offer other
opens --expect "update: this is KRNL OS $old" --expect "update: $new refused" --shot "$dir/shots/3-refused.png"
unchanged

echo "== 4. $new signed with the pinned key: installed"
offer pinned
opens --expect "update: $new installed" --shot "$dir/shots/4-installed.png"
if [ "$(fingerprint)" = "$before" ]; then
  echo "the app says it installed $new, but its files are unchanged" >&2
  exit 1
fi
if [ "$bundle" = appimage ] && ! cmp -s "$bin" "$dir/serve/$package"; then
  echo "the installed AppImage is not the one the channel offered" >&2
  exit 1
fi
echo "the installed app changed: $(version)"

echo "== 5. it starts as $new, up to date"
if [ "$bundle" = app ]; then
  if [ "$made_key" = yes ]; then
    forget_key
    echo "deleted the key $old made: macOS would ask before letting $new, signed ad hoc, read it"
  else
    echo "this Mac had a KRNL OS key before the test, so macOS will ask whether $new may read it" >&2
  fi
fi
opens --expect "update: this is KRNL OS $new" --expect "update: up to date" --shot "$dir/shots/5-new.png"
echo "the update test passed"
