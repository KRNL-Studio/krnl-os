#!/usr/bin/env bash
# Provision an unregistered base image. Run as the runner host's own user, not root.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"
base=${CI_RUNNER_HOME:-$HOME/krnl-build/ci}
vol=$base/vol
release=${1:?Ubuntu label required}
# The Rust toolchain to bake in: krnl/rust-toolchain.toml's channel.
toolchain=${2:?Rust toolchain required, as in krnl/rust-toolchain.toml}
case "$release" in
  2204) version=22.04 ;;
  2404) version=24.04 ;;
  2604) version=26.04 ;;
  *) exit 2 ;;
esac
mountpoint -q "$vol"
test -w /dev/kvm
port=$((30000 + 10#$release))
key="$vol/staging/guest-proof-key"
image="$vol/images/ubuntu-$release.qcow2"
seed="$vol/staging/seed-$release.iso"
config="$vol/staging/user-$release.yml"
meta="$vol/staging/meta-$release.yml"
network="$vol/staging/network-$release.yml"
runtime="$base/control"
mkdir -p -m 700 "$runtime"
[[ -s "$key" && -s "$key.pub" ]]
[[ ! -e "$image" ]]

# A sparse virtual disk shares the quota with the other Ubuntu images and job overlays.
cp --sparse=always "$vol/staging/ubuntu-$version-minimal-cloudimg-amd64.img" "$image"
qemu-img resize -f qcow2 "$image" 23G
{
  printf '#cloud-config\nusers:\n  - name: ci\n    uid: 1000\n    shell: /bin/bash\n    lock_passwd: true\n    sudo: ALL=(ALL) NOPASSWD:ALL\n    ssh_authorized_keys:\n      - %s\n' "$(cat "$key.pub")"
  printf 'ssh_pwauth: false\nwrite_files:\n  - path: /usr/local/sbin/krnl-ci-provision\n    permissions: "0755"\n    encoding: b64\n    content: %s\n' "$(base64 -w 0 provision-guest.sh)"
  printf 'runcmd:\n  - [ bash, -ec, "/usr/local/sbin/krnl-ci-provision && touch /var/lib/krnl-ci-ready" ]\n'
} > "$config"
printf 'instance-id: krnl-ci-prepare-%s\nlocal-hostname: krnl-%s\n' "$release" "$release" > "$meta"
printf '%s\n' "$toolchain" > "$runtime/prepare-$release-toolchain"
cat > "$network" <<'NETWORK'
version: 2
ethernets:
  ci:
    match:
      macaddress: '52:54:00:72:01:01'
    dhcp4: true
NETWORK
xorriso -as mkisofs -quiet -volid CIDATA -joliet -rock -graft-points -output "$seed" \
  "user-data=$config" "meta-data=$meta" "network-config=$network" "job-start.sh=$PWD/job-start.sh" "listen.sh=$PWD/listen.sh" \
  "runner.service=$PWD/runner.service" "95-krnl-ci-port.rules=$PWD/95-krnl-ci-port.rules" \
  "bake-guest.sh=$PWD/bake-guest.sh" "rust-toolchain=$runtime/prepare-$release-toolchain" \
  "actions-runner-linux-x64-2.338.2.tar.gz=$vol/staging/actions-runner-linux-x64-2.338.2.tar.gz" \
  "node-v22.22.1-linux-x64.tar.xz=$vol/staging/node-v22.22.1-linux-x64.tar.xz"

runner_pid=
cleanup() {
  if [ -n "$runner_pid" ] && kill -0 "$runner_pid" 2>/dev/null; then
    kill -TERM "$runner_pid"
    wait "$runner_pid" || true
  fi
  for file in "$seed" "$config" "$meta" "$network" "$runtime/prepare-$release-hosts" "$runtime/prepare-$release-toolchain"; do
    if [ -f "$file" ]; then rm -- "$file"; fi
  done
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

qemu-system-x86_64 -machine pc,accel=kvm -smbios type=1,serial=ds=nocloud -cpu host -smp 2 -m 5632 -display none \
  -sandbox on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny \
  -monitor none -serial "file:$vol/logs/prepare-$release-console.log" -no-reboot \
  -drive "file=$image,if=virtio,format=qcow2,cache=writeback" -drive "file=$seed,if=virtio,format=raw,readonly=on" \
  -nic "user,model=virtio-net-pci,mac=52:54:00:72:01:01,hostfwd=tcp:127.0.0.1:$port-:22" &
runner_pid=$!
ssh_guest=(ssh -o BatchMode=yes -o ConnectTimeout=4 -o LogLevel=ERROR -o StrictHostKeyChecking=accept-new
  -o "UserKnownHostsFile=$runtime/prepare-$release-hosts" -p "$port" -i "$key" ci@127.0.0.1)
for _ in $(seq 1 120); do
  kill -0 "$runner_pid"
  if "${ssh_guest[@]}" true 2>/dev/null; then break; fi
  sleep 3
done
# A single poll returns when cloud-init finishes. No registration has taken place.
"${ssh_guest[@]}" 'timeout 1500 cloud-init status --wait; test -f /var/lib/krnl-ci-ready; . /etc/os-release; echo "$PRETTY_NAME ready"'
"${ssh_guest[@]}" 'sudo systemctl poweroff' || true
for _ in $(seq 1 30); do
  if ! kill -0 "$runner_pid" 2>/dev/null; then break; fi
  sleep 2
done
if kill -0 "$runner_pid" 2>/dev/null; then kill -TERM "$runner_pid"; fi
wait "$runner_pid"
runner_pid=
printf '%s\n' "$version" > "$vol/images/ubuntu-$release.ready"
