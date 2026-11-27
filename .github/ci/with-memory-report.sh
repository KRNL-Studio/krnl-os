#!/usr/bin/env bash
# Sample the whole guest, including services and concurrent build processes.
set -euo pipefail
samples=$(mktemp)
sample() {
  awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo >> "$samples"
}
sample
(while sleep 1; do sample; done) &
monitor=$!
report() {
  kill "$monitor" 2>/dev/null || true
  wait "$monitor" 2>/dev/null || true
  sample
  awk 'NR == 1 || $1 < min { min = $1 } END { print "Lowest sampled MemAvailable: " min " MiB" }' "$samples"
  rm -f -- "$samples"
  free -m
}
trap report EXIT
"$@"
