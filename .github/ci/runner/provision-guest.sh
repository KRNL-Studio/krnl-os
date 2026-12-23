#!/usr/bin/env bash
# Runs as root inside the new Ubuntu guest during image preparation.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
. /etc/os-release

# Keep background upgrades from taking the dpkg lock during a job.
printf '%s\n' 'DPkg::Lock::Timeout "300";' > /etc/apt/apt.conf.d/99-krnl-lock-timeout
for unit in unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer; do
  if systemctl cat "$unit" > /dev/null 2>&1; then
    systemctl disable --now "$unit"
  fi
done

apt-get -o DPkg::Lock::Timeout=300 update -q
packages=(build-essential ca-certificates curl dbus dbus-user-session file git gnupg jq
  libclang-dev libdbus-1-dev libgtk-3-dev libicu-dev libkrb5-3 libssl-dev libwebkit2gtk-4.1-dev
  libxdo-dev librsvg2-dev zlib1g-dev openssh-server openssl patchelf pkg-config python3-yaml
  gnome-keyring imagemagick unzip xauth xvfb xdg-utils)
case "$VERSION_CODENAME" in
  jammy) packages+=(gcc-aarch64-linux-gnu libc6-dev-arm64-cross qemu-user-static libfuse2) ;;
  noble) packages+=(libc6-arm64-cross libgcc-s1-arm64-cross qemu-user-static libfuse2t64) ;;
  resolute) packages+=(libfuse2t64) ;;
  *) exit 2 ;;
esac
apt-get -o DPkg::Lock::Timeout=300 install --no-install-recommends -y -q "${packages[@]}"

# gh is needed by the smoke path check and release publishing. Ubuntu's package is sufficient.
apt-get -o DPkg::Lock::Timeout=300 install --no-install-recommends -y -q gh
install -d -o ci -g ci /opt/actions-runner /opt/hostedtoolcache
install -d /usr/local/lib/krnl-ci /run/krnl-ci-seed
mount -o ro LABEL=CIDATA /run/krnl-ci-seed
trap 'umount /run/krnl-ci-seed' EXIT
runner=/run/krnl-ci-seed/actions-runner-linux-x64-2.338.2.tar.gz
printf '%s  %s\n' baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40 "$runner" | sha256sum -c --strict
runuser -u ci -- tar -xzf "$runner" -C /opt/actions-runner
runuser -u ci -- /opt/actions-runner/bin/Runner.Listener --version
node_tar=/run/krnl-ci-seed/node-v22.22.1-linux-x64.tar.xz
printf '%s  %s\n' 9a6bc82f9b491279147219f6a18add1e18424dce90d41d2a5fcd69d4924ba3aa "$node_tar" | sha256sum -c --strict
node_path=/opt/hostedtoolcache/node/22.22.1/x64
install -d -o ci -g ci /opt/hostedtoolcache/node "$node_path"
tar -xJf "$node_tar" -C "$node_path" --strip-components=1
install -o ci -g ci -m 644 /dev/null "$node_path.complete"
for exe in node npm npx corepack; do ln -s "$node_path/bin/$exe" "/usr/local/bin/$exe"; done
node --version
install -m 755 /run/krnl-ci-seed/job-start.sh /usr/local/lib/krnl-ci/job-start.sh
install -m 755 /run/krnl-ci-seed/listen.sh /usr/local/lib/krnl-ci/listen
install -m 644 /run/krnl-ci-seed/runner.service /etc/systemd/system/krnl-actions-runner.service
install -m 644 /run/krnl-ci-seed/95-krnl-ci-port.rules /etc/udev/rules.d/95-krnl-ci-port.rules
loginctl enable-linger ci
# Rust and sccache, so jobs need not download them (ci-runner.py bakes an existing image the same way).
# The 22.04 and 24.04 guests build krnld for arm64 too (krnld-release.yml).
case "$VERSION_CODENAME" in
  jammy|noble) rust_targets=(aarch64-unknown-linux-gnu) ;;
  *) rust_targets=() ;;
esac
bash /run/krnl-ci-seed/bake-guest.sh "$(cat /run/krnl-ci-seed/rust-toolchain)" "${rust_targets[@]}"
apt-get clean
