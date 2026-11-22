#!/usr/bin/env bash
# This is the public Ed25519 verification key. The hosted receipt seed stays on the server.
# Leave the compile-time setting unset for a build without hosted backup.
set -euo pipefail
pin=${BACKUP_RECEIPT_PIN:-}
[ -n "$pin" ] || exit 0
if [[ ! "$pin" =~ ^[0-9a-f]{64}$ ]]; then
  echo 'KRNL_BACKUP_RECEIPT_PUBLIC_KEY must be a 32-byte public key in lower-case hex' >&2
  exit 1
fi
printf 'KRNL_BACKUP_RECEIPT_PUBLIC_KEY=%s\n' "$pin" >> "$GITHUB_ENV"
