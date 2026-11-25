#!/usr/bin/env bash
set -eo pipefail

# Installed apps use the default keychain. Give the test its own and restore the user's settings.
state="${RUNNER_TEMP:?}/mac-test-keychain"
keychain="$state/test.keychain-db"

restore() {
  if [ -f "$state/default" ]; then
    security default-keychain -d user -s "$(cat "$state/default")"
    keychains=()
    while IFS= read -r path; do keychains+=("$path"); done < "$state/search"
    security list-keychains -d user -s "${keychains[@]}"
  fi
  if [ -f "$keychain" ]; then security delete-keychain "$keychain"; fi
  rm -rf "$state"
}

if [ "$1" = cleanup ]; then
  restore
  exit
fi

umask 077
mkdir "$state"
security list-keychains -d user | sed -E 's/^ *"|" *$//g' > "$state/search"
original=$(security default-keychain -d user | sed -E 's/^ *"|" *$//g')
test -n "$original"
printf '%s\n' "$original" > "$state/default"
trap restore EXIT
password=$(openssl rand -hex 24)
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 3600 "$keychain"
security unlock-keychain -p "$password" "$keychain"
security list-keychains -d user -s "$keychain"
security default-keychain -d user -s "$keychain"
umask 022
TMPDIR="$state" SMOKE_MAC_WINDOW_ONLY=1 "$@"
