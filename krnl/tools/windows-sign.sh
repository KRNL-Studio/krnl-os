#!/usr/bin/env bash
# Signs one Windows program with KRNL Studio's code signing certificate (Authenticode), in place.
# Tauri's bundler calls it for each program it packs (`bundle.windows.signCommand`): the app, the
# installer's uninstaller and the installer itself. Only the release workflow's windows-installer job
# passes that setting, so no build or developer machine ever calls it.
#
#   krnl/tools/windows-sign.sh FILE
#
# The key never leaves its hardware. Code signing certificates are issued only on a hardware key
# (a USB token or a cloud HSM), and osslsigncode reaches it through the key's PKCS#11 module:
#
#   WINDOWS_PKCS11_MODULE     the PKCS#11 module's path on the runner (the HSM's library)
#   WINDOWS_PKCS11_KEY        the key's PKCS#11 URI, such as pkcs11:token=krnl;object=signing
#   WINDOWS_PKCS11_PIN_FILE   a file holding the key's PIN (an empty file for a key that has none)
#   WINDOWS_CERTIFICATE_FILE  the certificate and its chain up to the CA's root, as PEM, the
#                             signing certificate first
#   WINDOWS_TIMESTAMP_URL     an RFC 3161 time-stamping service (the CA's own, or DigiCert's)
#
# The time stamp keeps the signature valid after the certificate expires. Each signed program is
# checked with windows-check-signed.sh before it replaces the original. docs/release-runbook.md says
# what to create and where each value goes.
set -euo pipefail

file=${1:?usage: windows-sign.sh FILE}
: "${WINDOWS_PKCS11_MODULE:?the PKCS#11 module is not set}"
: "${WINDOWS_PKCS11_KEY:?the key URI is not set}"
: "${WINDOWS_CERTIFICATE_FILE:?the certificate file is not set}"
: "${WINDOWS_PKCS11_PIN_FILE:?the PIN file is not set}"
timestamp=${WINDOWS_TIMESTAMP_URL:-http://timestamp.digicert.com}

[ -f "$file" ] || { echo "windows-sign: no such file: $file" >&2; exit 1; }
[ -f "$WINDOWS_PKCS11_MODULE" ] || { echo "windows-sign: no PKCS#11 module at $WINDOWS_PKCS11_MODULE" >&2; exit 1; }
# The URI goes on osslsigncode's command line, which any process on the machine can read, so the
# PIN must never ride in it.
shopt -s nocasematch
[[ "$WINDOWS_PKCS11_KEY" != *pin-value* && "$WINDOWS_PKCS11_KEY" != *pin-source* ]] ||
  { echo "windows-sign: the key URI holds its PIN; put the PIN in WINDOWS_PKCS11_PIN_FILE" >&2; exit 1; }
shopt -u nocasematch
# Ubuntu 24.04's osslsigncode 2.8 crashes in the PKCS#11 engine when the certificate is not the
# key's, where it should refuse. The release builds 2.16 (osslsigncode-install.sh), and this refuses
# anything older.
said=$(osslsigncode --version 2> /dev/null || true)
have=$(printf '%s\n' "$said" | sed -n '1s/^osslsigncode \([0-9][0-9.]*\),.*/\1/p')
[ -n "$have" ] && [ "$(printf '%s\n' 2.16 "$have" | sort -V | head -n 1)" = 2.16 ] ||
  { echo "windows-sign: osslsigncode ${have:-is not installed}: 2.16 or later is needed (krnl/tools/osslsigncode-install.sh)" >&2; exit 1; }

# osslsigncode reaches the module through OpenSSL's PKCS#11 engine (the libengine-pkcs11-openssl
# package), and crashes when it has to find the engine itself, so it is named.
engine="$(openssl version -e | sed -n 's/^ENGINESDIR: "\(.*\)"$/\1/p')/pkcs11.so"
[ -f "$engine" ] || { echo "windows-sign: no PKCS#11 engine at $engine (libengine-pkcs11-openssl)" >&2; exit 1; }
# windows-release-test.sh stamps without a network, with a throwaway time-stamping key of its own
# (osslsigncode's built-in authority), named by KRNL_WINDOWS_SIGN_TEST_TSA, a folder holding tsa.pem
# and tsa.key; it sets WINDOWS_TSA_CA_FILE to tsa.pem for the check. The release workflow sets
# neither, and checks that every program it publishes carries a time stamp that verifies.
ts=(-ts "$timestamp")
if [ -n "${KRNL_WINDOWS_SIGN_TEST_TSA:-}" ]; then
  ts=(-TSA-certs "$KRNL_WINDOWS_SIGN_TEST_TSA/tsa.pem" -TSA-key "$KRNL_WINDOWS_SIGN_TEST_TSA/tsa.key")
fi

# osslsigncode writes a new file; the signed copy replaces the original only once it is whole.
signed=$(mktemp "${file}.signing.XXXXXX")
trap 'rm -f "$signed"' EXIT
rm -f "$signed"
# The PIN is read from its file, never put on a command line where any process could see it.
# osslsigncode refuses an empty file, so a key with no PIN gets no -readpass.
pin=()
[ ! -s "$WINDOWS_PKCS11_PIN_FILE" ] || pin=(-readpass "$WINDOWS_PKCS11_PIN_FILE")
osslsigncode sign \
  -pkcs11engine "$engine" -pkcs11module "$WINDOWS_PKCS11_MODULE" \
  -key "$WINDOWS_PKCS11_KEY" "${pin[@]}" \
  -certs "$WINDOWS_CERTIFICATE_FILE" \
  -h sha256 -n 'KRNL OS' -i 'https://krnl.studio' \
  "${ts[@]}" \
  -in "$file" -out "$signed" > /dev/null
# Signed by the first certificate in the file, with a signature and a time stamp that verify.
bash "$(dirname "$0")/windows-check-signed.sh" "$WINDOWS_CERTIFICATE_FILE" "$signed" > /dev/null ||
  { echo "windows-sign: $(basename "$file") did not come out signed as it must be" >&2; exit 1; }
mv -f "$signed" "$file"
trap - EXIT
echo "windows-sign: signed $(basename "$file")"
