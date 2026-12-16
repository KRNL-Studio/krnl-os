#!/usr/bin/env bash
# The Windows release's test: signing (windows-sign.sh), the check that a release's installer and
# every program in it are signed and time-stamped, and the Windows installer's place in the release
# (release-assets.mjs and app.json).
#
#   krnl/tools/windows-release-test.sh DIR
#   krnl/tools/windows-release-test.sh --check-signed SERIAL FILE_OR_FOLDER...
#
# The first form is the test. DIR is a folder the test makes its own subfolder in; nothing else in
# DIR is touched. It runs on Linux, with no network and no real certificate: a SoftHSM token holds
# a throwaway key, as a cloud HSM or USB token would hold the real one, a certificate made for it
# stands in for the CA's, and osslsigncode's built-in time-stamping authority, with another
# throwaway key, stands in for the CA's time-stamping service. NSIS makes a small Windows program
# to sign. It needs osslsigncode 2.16 or later (osslsigncode-install.sh), softhsm2,
# libengine-pkcs11-openssl, nsis, openssl and Node. It checks:
#   1. windows-sign.sh signs a program in place, by the certificate given, time-stamped, and the
#      check below passes it;
#   2. with a certificate that is not the key's, the wrong PIN, no PKCS#11 module or an osslsigncode
#      older than 2.16, it fails and leaves the program as it was;
#   3. the check refuses a program that is unsigned, signed by another certificate, signed with no
#      time stamp, or changed after signing, and in a folder looks at every .exe and .dll;
#   4. release-assets.mjs lays the installer out as krnl-os_X_x64-setup.exe with its signature, and
#      app.json names it for windows-x86_64 and windows-x86_64-nsis; two installers are refused.
#
# The second form is that check, run by the release workflow on the installer and on what 7-Zip
# unpacks from it: each file, and each .exe and .dll in each folder, carries an Authenticode
# signature whose digest matches the file, made by the certificate with this serial number, and a
# time stamp. Who issued the certificate is not checked here (Windows checks that, in open-windows).
set -euo pipefail

check_signed() { # SERIAL FILE_OR_FOLDER...
  local serial=${1^^} files=() f out signer bad=0
  shift
  for f in "$@"; do
    if [ -d "$f" ]; then
      while IFS= read -r -d '' g; do files+=("$g"); done < <(find "$f" -type f \( -iname '*.exe' -o -iname '*.dll' \) -print0)
    else files+=("$f")
    fi
  done
  [ "${#files[@]}" -gt 0 ] || { echo "check-signed: no programs to check" >&2; return 1; }
  for f in "${files[@]}"; do
    # verify fails when it cannot reach the CA's root, which is not what is checked here.
    out=$(osslsigncode verify -in "$f" 2>&1 || true)
    signer=$(printf '%s\n' "$out" | sed -n '/^Signer.s certificate:/,/Serial/ s/^[[:space:]]*Serial : \([0-9A-Fa-f]*\).*/\1/p' | head -n 1)
    current=$(printf '%s\n' "$out" | sed -n 's/^Current message digest *: *\([0-9A-F]*\).*/\1/p' | head -n 1)
    calculated=$(printf '%s\n' "$out" | sed -n 's/^Calculated message digest *: *\([0-9A-F]*\).*/\1/p' | head -n 1)
    # A file changed after signing shows the two digests differing, and no signer.
    if [ -n "$current" ] && [ "$current" != "$calculated" ]; then echo "check-signed: $f was changed after it was signed" >&2; bad=1
    elif [ -z "$current" ] || [ -z "$signer" ]; then echo "check-signed: $f is not signed" >&2; bad=1
    elif [ "${signer^^}" != "$serial" ]; then echo "check-signed: $f is signed by certificate $signer, not $serial" >&2; bad=1
    elif grep -q 'Timestamp is not available' <<< "$out"; then echo "check-signed: $f has no time stamp" >&2; bad=1
    else echo "check-signed: $f signed and time-stamped"
    fi
  done
  return "$bad"
}

if [ "${1:-}" = --check-signed ]; then
  [ $# -ge 3 ] || { echo "usage: windows-release-test.sh --check-signed SERIAL FILE_OR_FOLDER..." >&2; exit 2; }
  shift
  check_signed "$@"
  exit
fi

[ $# -eq 1 ] || { echo "usage: windows-release-test.sh DIR" >&2; exit 2; }
dir=$(mkdir -p "$1" && cd "$1" && pwd)
tools=$(cd "$(dirname "$0")" && pwd)
version=0.4.2
for cmd in osslsigncode softhsm2-util makensis openssl node npx sha256sum; do
  command -v "$cmd" > /dev/null || { echo "windows-release-test: $cmd is not installed" >&2; exit 1; }
done
module=$(find /usr/lib /usr/local/lib -name libsofthsm2.so -print -quit 2> /dev/null || true)
[ -n "$module" ] || { echo "windows-release-test: SoftHSM's PKCS#11 module is not installed" >&2; exit 1; }

failures=0
pass() { echo "ok    $1"; }
fail() { echo "FAIL  $1" >&2; failures=$((failures + 1)); }

work=$(mktemp -d "$dir/windows-release.XXXXXX")
finish() {
  local status=$?
  if [ "$status" -eq 0 ]; then rm -rf "$work"
  else echo "windows release test kept $work" >&2
  fi
}
trap finish EXIT
mkdir -p "$work/hsm/tokens" "$work/keys" "$work/tsa"

# The token, holding a throwaway key as an HSM holds the real one.
export SOFTHSM2_CONF="$work/hsm/softhsm2.conf"
printf 'directories.tokendir = %s\nobjectstore.backend = file\nlog.level = ERROR\n' "$work/hsm/tokens" > "$SOFTHSM2_CONF"
printf '123456' > "$work/hsm/pin"
printf '654321' > "$work/hsm/wrong-pin"
softhsm2-util --init-token --free --label krnl-test --pin 123456 --so-pin 12345678 > /dev/null
# Its certificate, standing in for the CA's, and another key's certificate.
certificate() { # KEY OUT: a code signing certificate for that key
  openssl req -x509 -new -days 2 -key "$1" -subj '/CN=KRNL OS test signing (throwaway)/O=Test' \
    -addext 'keyUsage=critical,digitalSignature' -addext 'extendedKeyUsage=codeSigning' -out "$2" 2> /dev/null
}
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$work/keys/signing.key" 2> /dev/null
certificate "$work/keys/signing.key" "$work/keys/signing.pem"
softhsm2-util --import "$work/keys/signing.key" --token krnl-test --label signing --id 01 --pin 123456 > /dev/null
rm "$work/keys/signing.key"
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$work/keys/other.key" 2> /dev/null
certificate "$work/keys/other.key" "$work/keys/other.pem"
# The time-stamping authority, standing in for the CA's service.
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$work/tsa/tsa.key" 2> /dev/null
openssl req -x509 -new -days 2 -key "$work/tsa/tsa.key" -subj '/CN=KRNL OS test time stamps (throwaway)' \
  -addext 'keyUsage=critical,digitalSignature' -addext 'extendedKeyUsage=critical,timeStamping' -out "$work/tsa/tsa.pem" 2> /dev/null
serial=$(openssl x509 -in "$work/keys/signing.pem" -noout -serial | sed 's/^serial=//')
other_serial=$(openssl x509 -in "$work/keys/other.pem" -noout -serial | sed 's/^serial=//')

# A small Windows program, as NSIS makes the installer.
printf 'OutFile "%s"\nRequestExecutionLevel user\nSection\nSectionEnd\n' "$work/program.exe" > "$work/program.nsi"
makensis -V1 "$work/program.nsi" > /dev/null

sign() { # FILE [VAR=VALUE...]: windows-sign.sh as the release workflow runs it, but for the test's token
  env WINDOWS_PKCS11_MODULE="$module" WINDOWS_PKCS11_KEY='pkcs11:token=krnl-test;object=signing;type=private' \
    WINDOWS_CERTIFICATE_FILE="$work/keys/signing.pem" WINDOWS_PKCS11_PIN_FILE="$work/hsm/pin" \
    KRNL_WINDOWS_SIGN_TEST_TSA="$work/tsa" "${@:2}" bash "$tools/windows-sign.sh" "$1"
}
checked() { bash "$0" --check-signed "$@"; }

# 1. Signed in place, by the certificate given, and time-stamped.
mkdir -p "$work/signed"
cp "$work/program.exe" "$work/signed/app.exe"
if sign "$work/signed/app.exe" > "$work/sign.txt" 2>&1 && checked "$serial" "$work/signed/app.exe" > "$work/check.txt" 2>&1 &&
  [ -z "$(find "$work/signed" -name '*.signing.*')" ]; then
  pass "a program is signed in place, by the certificate given, and time-stamped"
else cat "$work/sign.txt" "$work/check.txt" >&2; fail "a program is signed"
fi

# 2. Nothing changes when signing fails.
unchanged() { # WHAT FILE [VAR=VALUE...]
  local before after
  cp "$work/program.exe" "$2"
  before=$(sha256sum < "$2")
  if sign "$2" "${@:3}" > "$work/refused.txt" 2>&1; then fail "$1: signed"
  elif after=$(sha256sum < "$2") && [ "$before" = "$after" ] && [ -z "$(find "$(dirname "$2")" -name '*.signing.*')" ]; then
    pass "$1: refused, the program as it was ($(tail -n 1 "$work/refused.txt"))"
  else fail "$1: the program was changed, or a partial copy left"
  fi
}
mkdir -p "$work/refused"
unchanged "a certificate that is not the key's" "$work/refused/a.exe" WINDOWS_CERTIFICATE_FILE="$work/keys/other.pem"
unchanged "the wrong PIN" "$work/refused/b.exe" WINDOWS_PKCS11_PIN_FILE="$work/hsm/wrong-pin"
unchanged "no PKCS#11 module" "$work/refused/c.exe" WINDOWS_PKCS11_MODULE="$work/missing.so"
mkdir -p "$work/old-osslsigncode"
printf '#!/bin/sh\necho "osslsigncode 2.8, using:"\n' > "$work/old-osslsigncode/osslsigncode"
chmod +x "$work/old-osslsigncode/osslsigncode"
unchanged "an osslsigncode older than 2.16" "$work/refused/d.exe" PATH="$work/old-osslsigncode:$PATH"

# 3. What the release's check refuses.
refused() { # WHAT EXPECTED SERIAL FILE_OR_FOLDER...
  if checked "${@:3}" > "$work/checked.txt" 2>&1; then fail "$1: passed"
  elif grep -qF "$2" "$work/checked.txt"; then pass "$1: $(grep -F "$2" "$work/checked.txt" | head -n 1)"
  else fail "$1: said $(cat "$work/checked.txt")"
  fi
}
mkdir -p "$work/case/inner"
cp "$work/program.exe" "$work/case/unsigned.exe"
refused "unsigned" "is not signed" "$serial" "$work/case/unsigned.exe"
refused "signed by another certificate" "not ${other_serial^^}" "$other_serial" "$work/signed/app.exe"
cp "$work/program.exe" "$work/case/no-stamp.exe"
osslsigncode sign -certs "$work/keys/other.pem" -key "$work/keys/other.key" -h sha256 \
  -in "$work/case/no-stamp.exe" -out "$work/case/no-stamp.signed.exe" > /dev/null
refused "signed with no time stamp" "has no time stamp" "$other_serial" "$work/case/no-stamp.signed.exe"
cp "$work/signed/app.exe" "$work/case/changed.exe"
printf 'X' | dd of="$work/case/changed.exe" bs=1 seek=40000 conv=notrunc status=none
refused "changed after signing" "was changed after it was signed" "$serial" "$work/case/changed.exe"
cp "$work/signed/app.exe" "$work/case/inner/app.exe"
cp "$work/program.exe" "$work/case/inner/plugin.DLL"
refused "a folder with one unsigned plugin" "plugin.DLL is not signed" "$serial" "$work/case/inner"
refused "a folder with no programs" "no programs to check" "$serial" "$work/keys"

# 4. The installer in the release: laid out, signed for the version, and in app.json.
npx --yes "${TAURI_CLI:-@tauri-apps/cli@2.12.4}" signer generate --ci -f -p '' -w "$work/keys/pinned.key" > /dev/null
release_sign() { npx --yes "${TAURI_CLI:-@tauri-apps/cli@2.12.4}" signer sign --private-key-path "$work/keys/pinned.key" --password '' --app-version "$version" "$1" > /dev/null; }
mkdir -p "$work/app/nsis"
printf deb > "$work/app/KRNL OS_${version}_amd64.deb"
printf appimage > "$work/app/KRNL OS_${version}_amd64.AppImage"
printf app > "$work/app/KRNL OS.app.tar.gz"
printf dmg > "$work/app/KRNL OS_${version}_universal.dmg"
cp "$work/signed/app.exe" "$work/app/nsis/KRNL OS_${version}_x64-setup.exe"
for f in "$work/app/KRNL OS_${version}_amd64.deb" "$work/app/KRNL OS_${version}_amd64.AppImage" "$work/app/KRNL OS.app.tar.gz" \
  "$work/app/nsis/KRNL OS_${version}_x64-setup.exe"; do release_sign "$f"; done
assets() { node "$tools/release-assets.mjs" --version "$version" --base https://example.invalid/app-v$version --out "$work/out" --pubkey "$work/keys/pinned.key.pub" "$work/app"; }
if assets > "$work/assets.txt" 2>&1 && node -e '
  const fs = require("fs");
  const [out, v] = process.argv.slice(1);
  const m = JSON.parse(fs.readFileSync(`${out}/app.json`, "utf8"));
  const file = `krnl-os_${v}_x64-setup.exe`;
  const sig = fs.readFileSync(`${out}/${file}.sig`, "utf8");
  for (const key of ["windows-x86_64", "windows-x86_64-nsis"]) {
    const p = m.platforms[key];
    if (!p || p.url !== `https://example.invalid/app-v${v}/${file}` || p.signature !== sig) { console.error(key, p); process.exit(1); }
  }
  if (Object.keys(m.platforms).length !== 9) { console.error(Object.keys(m.platforms)); process.exit(1); }
' "$work/out" "$version" && cmp -s "$work/out/krnl-os_${version}_x64-setup.exe" "$work/signed/app.exe"; then
  pass "the installer is laid out with its signature, and app.json names it for Windows"
else cat "$work/assets.txt" >&2; fail "the installer is laid out"
fi
cp "$work/app/nsis/KRNL OS_${version}_x64-setup.exe" "$work/app/KRNL OS_${version}_x64-setup.exe"
rm -rf "$work/out"
if assets > "$work/two.txt" 2>&1; then fail "two installers: laid out"
elif grep -qF 'expected one Windows installer, found 2' "$work/two.txt" && [ ! -e "$work/out" ]; then pass "two installers: $(cat "$work/two.txt")"
else fail "two installers: said $(cat "$work/two.txt")"
fi

[ "$failures" = 0 ] || { echo "$failures failed" >&2; exit 1; }
pass "the Windows release test passed"
