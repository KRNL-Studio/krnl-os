#!/usr/bin/env bash
# Checks that Windows programs carry KRNL Studio's Authenticode signature, made by one certificate
# and time-stamped, as a release must ship them.
#
#   krnl/tools/windows-check-signed.sh CERTIFICATE FILE_OR_FOLDER...
#
# CERTIFICATE is the signing certificate and its chain up to the CA's root, as PEM, the signing
# certificate first (the release's WINDOWS_CERTIFICATE). For each file, and each .exe and .dll in
# each folder (a folder with none fails):
#   - it carries one signature: osslsigncode passes a file if any of its signatures verifies, and
#     Windows reads the first, so a second one nested in it could hide a first that does not verify;
#   - the signature's digest matches the file, so nothing changed after signing;
#   - the signer is the first certificate in CERTIFICATE, by issuer and serial number;
#   - the signature verifies, with CERTIFICATE's chain as the only trusted roots;
#   - it carries a time stamp that verifies against WINDOWS_TSA_CA_FILE (unset: the system's CA
#     certificates, which hold the time-stamping services' roots), so it stays valid after the
#     certificate expires.
# It needs osslsigncode 2.16 or later (osslsigncode-install.sh) and openssl. windows-sign.sh runs it
# on each program it signs, and the release workflow on the installer and on what 7-Zip unpacks from it.
set -euo pipefail

certificate=${1:?usage: windows-check-signed.sh CERTIFICATE FILE_OR_FOLDER...}
shift
[ $# -gt 0 ] || { echo "usage: windows-check-signed.sh CERTIFICATE FILE_OR_FOLDER..." >&2; exit 2; }
tsa=${WINDOWS_TSA_CA_FILE:-/etc/ssl/certs/ca-certificates.crt}
# osslsigncode prints names as RFC 2253 does: the last part first, separated by commas, and
# letters outside ASCII as they are.
issuer=$(openssl x509 -in "$certificate" -noout -issuer -nameopt RFC2253,-esc_msb | sed 's/^issuer=//')
serial=$(openssl x509 -in "$certificate" -noout -serial | sed 's/^serial=//')
[ -n "$issuer" ] && [ -n "$serial" ] || { echo "check-signed: no certificate in $certificate" >&2; exit 2; }

list=$(mktemp)
trap 'rm -f "$list"' EXIT
files=()
for f in "$@"; do
  if [ -d "$f" ]; then
    # "$f/" so a folder given as a link is searched too.
    find "$f/" -type f \( -iname '*.exe' -o -iname '*.dll' \) -print0 > "$list" ||
      { echo "check-signed: could not search all of $f" >&2; exit 1; }
    [ -s "$list" ] || { echo "check-signed: $f holds no programs to check" >&2; exit 1; }
    while IFS= read -r -d '' g; do files+=("$g"); done < "$list"
  else files+=("$f")
  fi
done

# The first signer's line, from the "Signer's certificate:" block (not the time stamp's signer).
signer() { # FIELD OUTPUT
  printf '%s\n' "$2" | sed -n "/^Signer.s certificate:/,/^Message digest algorithm:/ s/^[[:space:]]*$1 *: \(.*\)$/\1/p" | head -n 1
}

bad=0
for f in "${files[@]}"; do
  out=$(osslsigncode verify -in "$f" -CAfile "$certificate" -TSA-CAfile "$tsa" 2>&1) && verified=1 || verified=0
  current=$(printf '%s\n' "$out" | sed -n 's/^Current message digest *: *\([0-9A-F]*\).*/\1/p' | head -n 1)
  calculated=$(printf '%s\n' "$out" | sed -n 's/^Calculated message digest *: *\([0-9A-F]*\).*/\1/p' | head -n 1)
  signatures=$(grep -c '^Signature Index:' <<< "$out" || true)
  by_serial=$(signer Serial "$out")
  by_issuer=$(signer Issuer "$out")
  # A file changed after signing shows the two digests differing.
  if [ -n "$current" ] && [ "$current" != "$calculated" ]; then echo "check-signed: $f was changed after it was signed" >&2; bad=1
  elif [ -z "$current" ] || [ -z "$by_serial" ]; then echo "check-signed: $f is not signed" >&2; bad=1
  elif [ "$signatures" != 1 ]; then echo "check-signed: $f carries $signatures signatures, not one" >&2; bad=1
  elif [ "${by_serial^^}" != "${serial^^}" ] || [ "$by_issuer" != "$issuer" ]; then
    echo "check-signed: $f is signed by certificate $by_serial from $by_issuer, not $serial from $issuer" >&2; bad=1
  elif grep -q 'Timestamp is not available' <<< "$out" || ! grep -q '^Countersignatures:' <<< "$out"; then
    echo "check-signed: $f has no time stamp" >&2; bad=1
  elif ! grep -q '^Timestamp Server Signature verification: ok' <<< "$out"; then
    echo "check-signed: $f has a time stamp that does not verify against $tsa" >&2; bad=1
  elif [ "$verified" != 1 ] || ! grep -q '^Signature verification: ok' <<< "$out"; then
    echo "check-signed: $f has a signature that does not verify against the chain in $certificate" >&2; bad=1
  else echo "check-signed: $f signed and time-stamped"
  fi
done
exit "$bad"
