#!/usr/bin/env bash
# Runs independent commands at the same time, in one job:
#
#   .github/ci/at-once.sh 'npm run typecheck' 'npm run lint:code'
#
# Each command's output is kept apart and printed whole, in the order given, with how long it took.
# All of them run to the end. Fails if any command fails, and names each that did.
set -uo pipefail

[ $# -gt 0 ] || { echo "usage: at-once.sh COMMAND..." >&2; exit 2; }
commands=("$@")
logs=$(mktemp -d) || exit 1
trap 'rm -rf "$logs"' EXIT

pids=()
for i in "${!commands[@]}"; do
  (
    SECONDS=0
    bash -c "${commands[i]}" > "$logs/$i" 2>&1 < /dev/null
    code=$?
    echo "$SECONDS" > "$logs/$i.seconds"
    exit "$code"
  ) &
  pids+=("$!")
done

failed=0
for i in "${!commands[@]}"; do
  code=0
  wait "${pids[i]}" || code=$?
  seconds=$(cat "$logs/$i.seconds" 2> /dev/null || echo '?')
  if [ "$code" -eq 0 ]; then
    echo "::group::ok (${seconds}s): ${commands[i]}"
    cat "$logs/$i"
    echo "::endgroup::"
  else
    # Not in a group, so the failure is open in the log.
    echo "FAILED (${seconds}s, exit $code): ${commands[i]}"
    cat "$logs/$i"
    echo "::error::${commands[i]} failed with exit code $code"
    failed=1
  fi
done
exit "$failed"
