#!/usr/bin/env bash
# Bake into a guest image what every job used to download: rustup with the core's Rust toolchain
# (krnl/rust-toolchain.toml) and sccache. Runs as root inside the guest, from provision-guest.sh for
# a new image or `ci-runner.py bake` for an existing one. Arguments: the toolchain, then any extra
# targets. A job whose toolchain differs still works: dtolnay/rust-toolchain fetches it as before.
set -euo pipefail
toolchain=${1:?toolchain required}
shift
RUSTUP_VERSION=1.29.0
RUSTUP_SHA256=4acc9acc76d5079515b46346a485974457b5a79893cfb01112423c89aeb5aa10
SCCACHE_VERSION=0.19.0
SCCACHE_SHA256=aa73c7270c997894038c0d8f0d297865f57569e1687883322bc431713d4bb9dd

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
chmod 755 "$work"
curl -fsSL --retry 5 -o "$work/rustup-init" \
  "https://static.rust-lang.org/rustup/archive/$RUSTUP_VERSION/x86_64-unknown-linux-gnu/rustup-init"
printf '%s  %s\n' "$RUSTUP_SHA256" "$work/rustup-init" | sha256sum -c --strict
chmod 755 "$work/rustup-init"
targets=()
for target in "$@"; do targets+=(--target "$target"); done
# The ci user's own rustup, where dtolnay/rust-toolchain looks for it (CARGO_HOME is ~/.cargo).
runuser -u ci -- env HOME=/home/ci "$work/rustup-init" -y --no-modify-path --profile minimal \
  --default-toolchain "$toolchain" --component rustfmt --component clippy "${targets[@]}"
runuser -u ci -- env HOME=/home/ci /home/ci/.cargo/bin/rustup --version
runuser -u ci -- env HOME=/home/ci /home/ci/.cargo/bin/cargo --version

curl -fsSL --retry 5 -o "$work/sccache.tar.gz" \
  "https://github.com/mozilla/sccache/releases/download/v$SCCACHE_VERSION/sccache-v$SCCACHE_VERSION-x86_64-unknown-linux-musl.tar.gz"
printf '%s  %s\n' "$SCCACHE_SHA256" "$work/sccache.tar.gz" | sha256sum -c --strict
tar -xzf "$work/sccache.tar.gz" -C "$work" --strip-components=1
install -m 755 "$work/sccache" /usr/local/bin/sccache
sccache --version

# The runner, and so every job, finds rustup on its PATH and need not install it.
install -d /etc/systemd/system/krnl-actions-runner.service.d
cat > /etc/systemd/system/krnl-actions-runner.service.d/rust.conf <<'EOF'
[Service]
Environment=PATH=/home/ci/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
EOF
apt-get clean
sync
