#!/usr/bin/env bash
set -euo pipefail
# The host retains this lease until this disposable guest has shut down.
exec 9<> /dev/virtio-ports/krnl-ci-admit
printf 'J' >&9
IFS= read -r -n 1 -t 21600 reply <&9
test "$reply" = Y
