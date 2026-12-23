#!/usr/bin/env bash
# Wait for the host to give this guest a build slot (broker() in ci-runner.py). While it does not, it
# sends one letter for the reason, and this prints it into the job's log on GitHub, which is public.
set -euo pipefail
# The host retains this lease until this disposable guest has shut down.
exec 9<> /dev/virtio-ports/krnl-ci-admit
# J asks for a slot. W says this script knows the reasons: an older one takes any letter but Y as a no.
printf 'JW' >&9
deadline=$((SECONDS + 21600))
while left=$((deadline - SECONDS)) && [ "$left" -gt 0 ] && IFS= read -r -n 1 -t "$left" reply <&9; do
  case "$reply" in
    Y) exit 0 ;;
    D) echo "krnl-ci: waiting. This runner's host is short of free disk, so no job starts until some is freed (RESERVE in .github/ci/runner/ci-runner.py)." ;;
    S) echo "krnl-ci: waiting. Every build slot on this runner's host is taken. This job starts when another ends." ;;
    *) break ;;
  esac
done
echo "krnl-ci: this runner's host did not start the job." >&2
exit 1
