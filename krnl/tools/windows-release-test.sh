#!/usr/bin/env bash
# The Windows release's test: signing (windows-sign.sh), the check that a release's installer and
# every program in it are signed and time-stamped (windows-check-signed.sh), and the Windows
# installer's place in the release (release-assets.mjs and app.json).
#
#   krnl/tools/windows-release-test.sh DIR
#
# DIR is a folder the test makes its own subfolder in; nothing else in DIR is touched. It runs on
# Linux with no real certificate: a SoftHSM token holds a throwaway key, as a cloud HSM or USB token
# would hold the real one, a certificate made for it stands in for the CA's, and osslsigncode's
# built-in time-stamping authority, with another throwaway key, stands in for the CA's time-stamping
# service. NSIS makes the Windows programs it signs. Its one download is the pinned Tauri CLI, which
# signs the update package as the release does. It needs osslsigncode 2.16 or later
# (osslsigncode-install.sh), softhsm2, libengine-pkcs11-openssl, nsis, 7-Zip, openssl and Node. It
# checks:
#   1. windows-sign.sh signs a program in place, by the certificate given, time-stamped, and the
#      check passes it;
#   2. it refuses, and leaves the program as it was, with a certificate that is not the key's, a
#      certificate file that starts with another certificate, the wrong PIN, a key URI that holds
#      the PIN, no PKCS#11 module or an osslsigncode older than 2.16; and a key with no PIN is not
#      given an empty one;
#   3. the check refuses a program that is unsigned, signed by another certificate, signed by a
#      certificate with the same serial number from another issuer, signed with no time stamp or
#      with one that does not verify, changed after signing, or carrying a second signature nested
#      in the first; in a folder it looks at every .exe and .dll, and a folder with none fails;
#   4. an NSIS installer signed as Tauri's bundler signs one (each plugin before it is packed, the
#      uninstaller through !uninstfinalize, the installer through !finalize) unpacks with 7-Zip into
#      the app, the uninstaller and the plugin, and the check passes every one of them; with the
#      plugin left unsigned, it refuses;
#   5. release-assets.mjs lays the installer out as krnl-os_X_x64-setup.exe with its signature, and
#      app.json names it for windows-x86_64 and windows-x86_64-nsis; two installers are refused.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: windows-release-test.sh DIR" >&2; exit 2; }
dir=$(mkdir -p "$1" && cd "$1" && pwd)
tools=$(cd "$(dirname "$0")" && pwd)
version=0.4.2
for cmd in osslsigncode softhsm2-util makensis 7z openssl node npx sha256sum; do
  command -v "$cmd" > /dev/null || { echo "windows-release-test: $cmd is not installed" >&2; exit 1; }
done
module=$(find /usr/lib /usr/local/lib -name libsofthsm2.so -print -quit 2> /dev/null || true)
[ -n "$module" ] || { echo "windows-release-test: SoftHSM's PKCS#11 module is not installed" >&2; exit 1; }
plugin=$(find /usr/share/nsis -path '*/x86-unicode/System.dll' -print -quit 2> /dev/null || true)
[ -n "$plugin" ] || { echo "windows-release-test: NSIS's System plugin is not installed" >&2; exit 1; }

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
# A certificate from another issuer that happens to have the same serial number.
openssl req -x509 -new -days 2 -key "$work/keys/other.key" -set_serial "0x$serial" -subj '/CN=Someone else' \
  -addext 'keyUsage=critical,digitalSignature' -addext 'extendedKeyUsage=codeSigning' -out "$work/keys/same-serial.pem" 2> /dev/null
cat "$work/keys/other.pem" "$work/keys/signing.pem" > "$work/keys/other-first.pem"

# A small Windows program, as NSIS makes the installer.
printf 'OutFile "%s"\nRequestExecutionLevel user\nSection\nSectionEnd\n' "$work/program.exe" > "$work/program.nsi"
makensis -V1 "$work/program.nsi" > /dev/null

# windows-sign.sh as the release workflow runs it, but for the test's token and time stamps.
signing=(WINDOWS_PKCS11_MODULE="$module" WINDOWS_PKCS11_KEY='pkcs11:token=krnl-test;object=signing;type=private'
  WINDOWS_CERTIFICATE_FILE="$work/keys/signing.pem" WINDOWS_PKCS11_PIN_FILE="$work/hsm/pin"
  KRNL_WINDOWS_SIGN_TEST_TSA="$work/tsa" WINDOWS_TSA_CA_FILE="$work/tsa/tsa.pem")
sign() { env "${signing[@]}" "${@:2}" bash "$tools/windows-sign.sh" "$1"; } # FILE [VAR=VALUE...]
checked() { env WINDOWS_TSA_CA_FILE="$work/tsa/tsa.pem" bash "$tools/windows-check-signed.sh" "$@"; } # CERTIFICATE FILE...

# 1. Signed in place, by the certificate given, and time-stamped.
mkdir -p "$work/signed"
cp "$work/program.exe" "$work/signed/app.exe"
if sign "$work/signed/app.exe" > "$work/sign.txt" 2>&1 && checked "$work/keys/signing.pem" "$work/signed/app.exe" > "$work/check.txt" 2>&1 &&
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
unchanged "a certificate file that starts with another certificate" "$work/refused/e.exe" WINDOWS_CERTIFICATE_FILE="$work/keys/other-first.pem"
unchanged "the wrong PIN" "$work/refused/b.exe" WINDOWS_PKCS11_PIN_FILE="$work/hsm/wrong-pin"
unchanged "no PKCS#11 module" "$work/refused/c.exe" WINDOWS_PKCS11_MODULE="$work/missing.so"
unchanged "a key URI that holds the PIN" "$work/refused/g.exe" \
  WINDOWS_PKCS11_KEY='pkcs11:token=krnl-test;object=signing;type=private?pin-value=123456'
mkdir -p "$work/old-osslsigncode"
printf '#!/bin/sh\necho "osslsigncode 2.8, using:"\n' > "$work/old-osslsigncode/osslsigncode"
chmod +x "$work/old-osslsigncode/osslsigncode"
unchanged "an osslsigncode older than 2.16" "$work/refused/d.exe" PATH="$work/old-osslsigncode:$PATH"
# A key with no PIN: osslsigncode refuses an empty -readpass file, so none is given. This stand-in
# osslsigncode records what it was asked and fails.
mkdir -p "$work/recording"
printf '#!/bin/sh\n[ "$1" = --version ] && { echo "osslsigncode 2.16, using:"; exit 0; }\necho "$@" > "%s"\nexit 1\n' \
  "$work/recording/args" > "$work/recording/osslsigncode"
chmod +x "$work/recording/osslsigncode"
: > "$work/hsm/no-pin"
cp "$work/program.exe" "$work/refused/f.exe"
sign "$work/refused/f.exe" PATH="$work/recording:$PATH" WINDOWS_PKCS11_PIN_FILE="$work/hsm/no-pin" > /dev/null 2>&1 || true
if grep -q -- '-pkcs11module' "$work/recording/args" 2> /dev/null && ! grep -q -- '-readpass' "$work/recording/args"; then
  pass "a key with no PIN is signed with no -readpass"
else fail "a key with no PIN: osslsigncode was asked $(cat "$work/recording/args" 2> /dev/null)"
fi

# 3. What the release's check refuses.
refused() { # WHAT EXPECTED CERTIFICATE FILE_OR_FOLDER...
  if checked "${@:3}" > "$work/checked.txt" 2>&1; then fail "$1: passed"
  elif grep -qF "$2" "$work/checked.txt"; then pass "$1: $(grep -F "$2" "$work/checked.txt" | head -n 1)"
  else fail "$1: said $(cat "$work/checked.txt")"
  fi
}
mkdir -p "$work/case/inner"
cp "$work/program.exe" "$work/case/unsigned.exe"
refused "unsigned" "is not signed" "$work/keys/signing.pem" "$work/case/unsigned.exe"
refused "signed by another certificate" "is signed by certificate" "$work/keys/other.pem" "$work/signed/app.exe"
cp "$work/program.exe" "$work/case/same-serial.exe"
osslsigncode sign -certs "$work/keys/same-serial.pem" -key "$work/keys/other.key" -h sha256 \
  -TSA-certs "$work/tsa/tsa.pem" -TSA-key "$work/tsa/tsa.key" \
  -in "$work/case/same-serial.exe" -out "$work/case/same-serial.signed.exe" > /dev/null
refused "the same serial number from another issuer" "from CN=Someone else, not" "$work/keys/signing.pem" "$work/case/same-serial.signed.exe"
cp "$work/program.exe" "$work/case/no-stamp.exe"
osslsigncode sign -certs "$work/keys/other.pem" -key "$work/keys/other.key" -h sha256 \
  -in "$work/case/no-stamp.exe" -out "$work/case/no-stamp.signed.exe" > /dev/null
refused "signed with no time stamp" "has no time stamp" "$work/keys/other.pem" "$work/case/no-stamp.signed.exe"
if env WINDOWS_TSA_CA_FILE="$work/keys/other.pem" bash "$tools/windows-check-signed.sh" "$work/keys/signing.pem" "$work/signed/app.exe" > "$work/checked.txt" 2>&1; then
  fail "a time stamp from an authority not trusted: passed"
elif grep -qF "has a time stamp that does not verify" "$work/checked.txt"; then pass "a time stamp from an authority not trusted: refused"
else fail "a time stamp from an authority not trusted: said $(cat "$work/checked.txt")"
fi
# A byte in the middle of the program, which the signature's digest covers.
cp "$work/signed/app.exe" "$work/case/changed.exe"
printf 'X' | dd of="$work/case/changed.exe" bs=1 seek=$(($(stat -c %s "$work/program.exe") / 2)) conv=notrunc status=none
refused "changed after signing" "was changed after it was signed" "$work/keys/signing.pem" "$work/case/changed.exe"
cp "$work/signed/app.exe" "$work/case/inner/app.exe"
cp "$work/program.exe" "$work/case/inner/plugin.DLL"
refused "a folder with one unsigned plugin" "plugin.DLL is not signed" "$work/keys/signing.pem" "$work/case/inner"
refused "a folder with no programs" "holds no programs to check" "$work/keys/signing.pem" "$work/keys"
refused "a signed program, and a folder with no programs" "holds no programs to check" "$work/keys/signing.pem" \
  "$work/signed/app.exe" "$work/keys"
# osslsigncode passes a file when any one of its signatures verifies. Here the first, by the release
# certificate, verifies, and a second, nested by another certificate, does not.
osslsigncode sign -nest -certs "$work/keys/other.pem" -key "$work/keys/other.key" -h sha256 \
  -TSA-certs "$work/tsa/tsa.pem" -TSA-key "$work/tsa/tsa.key" \
  -in "$work/signed/app.exe" -out "$work/case/nested.exe" > /dev/null
refused "a second signature nested in the first" "carries 2 signatures, not one" "$work/keys/signing.pem" "$work/case/nested.exe"

# 4. An installer signed as Tauri's bundler signs one, and what 7-Zip unpacks from it.
installer() { # FOLDER SIGN_THE_PLUGIN: an installer with an app, a plugin and an uninstaller
  local d=$1
  mkdir -p "$d/plugins"
  cp "$plugin" "$d/plugins/System.dll"
  cp "$work/signed/app.exe" "$d/app.exe"
  [ "$2" = no ] || sign "$d/plugins/System.dll" > /dev/null
  cat > "$d/setup.nsi" << NSI
Unicode true
!addplugindir /x86-unicode "$d/plugins"
OutFile "$d/setup.exe"
RequestExecutionLevel user
InstallDir "\$LOCALAPPDATA\krnl-test"
!uninstfinalize 'bash "$tools/windows-sign.sh" "%1"' = 0
!finalize 'bash "$tools/windows-sign.sh" "%1"' = 0
Section
  SetOutPath "\$INSTDIR"
  File "$d/app.exe"
  System::Call 'kernel32::GetTickCount()i.r0'
  WriteUninstaller "\$INSTDIR\uninstall.exe"
SectionEnd
Section Uninstall
  Delete "\$INSTDIR\app.exe"
SectionEnd
NSI
  env "${signing[@]}" makensis -V1 "$d/setup.nsi" > "$d/makensis.txt" 2>&1 &&
    7z x -y -o"$d/unpacked" "$d/setup.exe" > /dev/null &&
    [ -f "$d/unpacked/app.exe" ] && [ -f "$d/unpacked/uninstall.exe" ] && [ -f "$d/unpacked/\$PLUGINSDIR/System.dll" ]
}
if installer "$work/installer" yes && checked "$work/keys/signing.pem" "$work/installer/setup.exe" "$work/installer/unpacked" > "$work/checked.txt" 2>&1; then
  pass "an installer, its uninstaller and its plugin are signed, and 7-Zip unpacks each"
else cat "$work/installer/makensis.txt" "$work/checked.txt" >&2 2> /dev/null; fail "an installer is signed"
fi
if ! installer "$work/unsigned-plugin" no; then fail "an installer with an unsigned plugin: not made"
else refused "an installer with an unsigned plugin" "System.dll is not signed" "$work/keys/signing.pem" "$work/unsigned-plugin/unpacked"
fi

# 5. The installer in the release: laid out, signed for the version, and in app.json.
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
