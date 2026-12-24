#!/usr/bin/env bash
# Start the runners that build a release for Linux (the krnl-build label), just before pushing its tags
# or starting a rehearsal. Each takes one job, then its container and files are deleted. Without them
# the Linux build jobs wait in the queue.
#
#   .github/ci/build-runner/start.sh [--count N] [--host instabox:NAME | --host SSH_HOST]
#   .github/ci/build-runner/start.sh --stop [--host ...]
#
# Five serve a full release: three for the desktop app and two for krnld. The host is a Linux machine
# with Docker, 20 GB free in /data and 15 GB where Docker keeps its images: the Instabox krnl-builds
# (whose Docker storage is on /data too) unless told otherwise. Needs gh signed in as an
# administrator of the repository. No GitHub token goes to the host, only one-use registrations.
set -euo pipefail

repo=KRNL-Studio/krnl-os
count=5
host=instabox:krnl-builds
stop=
while [ $# -gt 0 ]; do
  case "$1" in
    --count) count=${2:?}; shift 2 ;;
    --host) host=${2:?}; shift 2 ;;
    --stop) stop=1; shift ;;
    *) sed -n '2,14s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
  esac
done
[[ "$count" =~ ^[1-9]$ ]] || { echo "--count is a number from 1 to 9" >&2; exit 2; }

ci=$(cd "$(dirname "$0")/.." && pwd)
rust=$(sed -n 's/^channel *= *"\(.*\)"/\1/p' "$ci/../../krnl/rust-toolchain.toml")

# Run a shell command on the host, with this script's standard input.
on() {
  case "$host" in
    instabox:*) instabox exec --stdin --timeout 600 "${host#instabox:}" -- "$1" ;;
    *) ssh -o BatchMode=yes "$host" "$1" ;;
  esac
}

if [ -n "$stop" ]; then
  runners() {
    gh api --paginate "repos/$repo/actions/runners?per_page=100" \
      --jq ".runners[] | select(.name | startswith(\"krnl-build-\")) | $1"
  }
  busy=$(runners 'select(.busy) | .name')
  [ -z "$busy" ] || { echo "still building: $busy" >&2; exit 1; }
  on 'docker ps -aq --filter label=krnl-build | xargs -r docker rm -f; sudo -n rm -rf /data/krnl-build/work' < /dev/null
  # A runner that never got a job stays listed until it is deleted here.
  for id in $(runners .id); do gh api -X DELETE "repos/$repo/actions/runners/$id"; done
  # Its idle pause is back on, so it stops costing money.
  case "$host" in instabox:*) instabox auto-suspend "${host#instabox:}" 10m > /dev/null; instabox suspend "${host#instabox:}" > /dev/null ;; esac
  echo "stopped the build runners on $host"
  exit 0
fi

case "$host" in
  instabox:*)
    instabox resume "${host#instabox:}" > /dev/null
    # A runner waiting for its job looks idle.
    instabox auto-suspend "${host#instabox:}" 0 > /dev/null ;;
esac

echo "building the image on $host (a few minutes the first time)"
COPYFILE_DISABLE=1 tar -C "$ci" -czf - build-runner/Dockerfile runner/bake-guest.sh runner/job-gate.sh |
  on "docker build -q -t krnl-build-runner -f build-runner/Dockerfile --build-arg RUST=$rust -"

for i in $(seq "$count"); do
  name=krnl-build-$(date +%s)-$i
  gh api -X POST "repos/$repo/actions/runners/generate-jitconfig" -f name="$name" -F runner_group_id=1 \
    -f 'labels[]=self-hosted' -f 'labels[]=linux' -f 'labels[]=x64' -f 'labels[]=krnl-build' --jq .encoded_jit_config |
    # The job's files and Cargo's downloads go on the host's large disk.
    on "read -r jit; dir=/data/krnl-build/work/$name; mkdir -p \$dir/work \$dir/registry; sudo -n chown -R 1000:1000 \$dir
        ACTIONS_RUNNER_INPUT_JITCONFIG=\$jit docker run -d --rm --init --name $name --label krnl-build \
          -e ACTIONS_RUNNER_INPUT_JITCONFIG -e CARGO_BUILD_JOBS=\$(nproc) \
          -v \$dir/work:/opt/actions-runner/_work -v \$dir/registry:/home/ci/.cargo/registry krnl-build-runner > /dev/null"
  echo "started $name"
done
echo "run $0 --stop${host:+ --host $host} once the builds have passed"
