#!/bin/sh
# Installs krnld @VERSION@, the helper that runs KRNL OS agents on a Mac or Linux machine.
#
#   curl -fsSL @BASE@/install.sh | sh
#
# This file is a template: krnld-assets.mjs fills in the @...@ values for each release and publishes
# the result beside that release's archives, so the script it serves names one release and pins the
# SHA-256 of each of its archives. How it checks what it downloads (docs/krnld.md, Install):
#
#   1. The archive for this machine must have the SHA-256 written below, or nothing is installed.
#   2. If minisign is installed, the archive's signature must also be KRNL's release key's, for this
#      version (the same check krnld's own updates make). Without minisign, step 1 is the check.
#   3. The krnld inside must say it is krnld @VERSION@ before it replaces anything.
#
# It puts krnld in ~/.local/bin, or KRNLD_INSTALL_DIR. KRNLD_INSTALL_FROM=DIR takes the archives (and
# their .sig files) from a folder instead of downloading them, with the same checks.
set -eu

VERSION='@VERSION@'
BASE='@BASE@'
# KRNL's release key (minisign @KEY_ID@), as krnld and the desktop app pin it.
PUBLIC_KEY='@PUBLIC_KEY@'

die() {
  printf 'krnld install: %s\n' "$*" >&2
  exit 1
}

fetch() { # NAME: into $work/NAME
  if [ -n "${KRNLD_INSTALL_FROM:-}" ]; then
    cp "$KRNLD_INSTALL_FROM/$1" "$work/$1" 2>/dev/null || die "$KRNLD_INSTALL_FROM has no $1"
  elif command -v curl > /dev/null 2>&1; then
    curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 -o "$work/$1" "$BASE/$1" || die "could not download $BASE/$1"
  elif command -v wget > /dev/null 2>&1; then
    wget -q --https-only -O "$work/$1" "$BASE/$1" || die "could not download $BASE/$1"
  else
    die "this needs curl or wget to download krnld"
  fi
}

sha256() {
  if command -v sha256sum > /dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum > /dev/null 2>&1; then shasum -a 256 "$1" | cut -d ' ' -f 1
  elif command -v openssl > /dev/null 2>&1; then openssl dgst -sha256 -r "$1" | cut -d ' ' -f 1
  else die "this needs sha256sum, shasum or openssl to check the download"
  fi
}

# Everything runs from main, called on the last line, so that `curl ... | sh` has read the whole
# script before any of it runs, and a download cut short runs nothing.
main() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64 | Linux-amd64) target=x86_64-unknown-linux-gnu sum='@SHA256_x86_64-unknown-linux-gnu@' ;;
    Linux-aarch64 | Linux-arm64) target=aarch64-unknown-linux-gnu sum='@SHA256_aarch64-unknown-linux-gnu@' ;;
    Darwin-arm64) target=aarch64-apple-darwin sum='@SHA256_aarch64-apple-darwin@' ;;
    Darwin-x86_64) target=x86_64-apple-darwin sum='@SHA256_x86_64-apple-darwin@' ;;
    *) die "krnld is not released for $(uname -s) on $(uname -m). On Windows, use Agents > Connect a device in KRNL OS." ;;
  esac

  dir=${KRNLD_INSTALL_DIR:-$HOME/.local/bin}
  name="krnld-$VERSION-$target.tar.gz"
  work=$(mktemp -d)
  new=
  trap 'rm -rf "$work"; if [ -n "$new" ]; then rm -f "$new"; fi' EXIT
  trap 'exit 1' HUP INT TERM

  echo "Downloading krnld $VERSION for $target"
  fetch "$name"
  got=$(sha256 "$work/$name")
  [ "$got" = "$sum" ] || die "$name is not the file this release published (SHA-256 $got, not $sum). Nothing was installed."

  if command -v minisign > /dev/null 2>&1; then
    fetch "$name.sig"
    # A .sig is base64 of minisign's signature file, as krnld's update reads it.
    { base64 -d < "$work/$name.sig" || base64 -D < "$work/$name.sig"; } > "$work/minisig" 2> /dev/null ||
      die "$name.sig is not a signature"
    said=$(minisign -V -q -P "$PUBLIC_KEY" -m "$work/$name" -x "$work/minisig" 2>&1 > /dev/null) ||
      die "$name is not signed by KRNL's release key ($said). Nothing was installed."
    # The signed comment's tab-separated fields name the file and the version it was signed for.
    fields=$(sed -n 's/^trusted comment: //p' "$work/minisig" | tr '\t' '\n')
    printf '%s\n' "$fields" | grep -qxF "file:$name" && printf '%s\n' "$fields" | grep -qxF "version:$VERSION" ||
      die "$name's signature is not for $name at version $VERSION. Nothing was installed."
    echo "Checked: SHA-256, and signed by KRNL's release key for $VERSION"
  else
    echo "Checked: SHA-256 (install minisign to check KRNL's signature too)"
  fi

  mkdir "$work/out"
  tar -xzf "$work/$name" -C "$work/out" krnld || die "$name holds no krnld"
  # krnld is run from the folder it goes in, not from the temporary folder, which many Linux servers
  # mount noexec. Under a name of its own until it has said its version, then renamed in the same
  # folder, so a running krnld or a second install never sees half a file.
  mkdir -p "$dir" || die "could not make $dir"
  new=$(mktemp "$dir/.krnld.XXXXXX") || die "could not write in $dir"
  cp "$work/out/krnld" "$new" && chmod 755 "$new" || die "could not write in $dir"
  said=$("$new" version < /dev/null 2>&1) || die "the downloaded krnld would not run: $said. Nothing was installed."
  [ "$said" = "krnld $VERSION" ] || die "the downloaded krnld says \"$said\", not \"krnld $VERSION\". Nothing was installed."
  mv -f "$new" "$dir/krnld" || die "could not put krnld in $dir"
  new=
  echo "Installed $said at $dir/krnld"

  case ":$PATH:" in
    *":$dir:"*) run=krnld ;;
    *) run="$dir/krnld"; echo "$dir is not on your PATH, so the commands below name it in full." ;;
  esac
  echo "Next, pair it with KRNL OS (Agents > Connect a device gives the address and code) and keep it running:"
  echo "  $run pair <address> <code> && $run service install --runner"
}

main
