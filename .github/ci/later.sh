#!/usr/bin/env bash
# Runs a command in the background of one job, across its steps:
#
#   .github/ci/later.sh start NAME COMMAND   starts it and returns at once
#   .github/ci/later.sh finish NAME          waits for it, prints its output, and fails if it failed
#
# Use it for work that later steps need but the next few do not. A job that starts something must
# finish it, or nobody sees it fail (test_workflow_scope.py checks). Linux only: it needs flock.
set -euo pipefail

usage() { echo "usage: later.sh start NAME COMMAND | finish NAME" >&2; exit 2; }
[ $# -ge 2 ] && [[ $2 =~ ^[a-z-]+$ ]] || usage
folder="${RUNNER_TEMP:?}/later/$2"

case "$1 $#" in
  'start 3')
    mkdir -p "${folder%/*}"
    mkdir "$folder" || { echo "later.sh: $2 was already started" >&2; exit 1; }
    # The background shell inherits this lock and holds it until it ends, however it ends.
    exec 9> "$folder/lock"
    flock 9
    # shellcheck disable=SC2016 # The background shell expands these.
    nohup bash -c '
      SECONDS=0
      code=0
      bash -c "$2" 9>&- || code=$?
      echo "exit code $code after ${SECONDS}s" > "$1/ended"
      exit "$code"
    ' later "$folder" "$3" > "$folder/log" 2>&1 < /dev/null &
    ;;
  'finish 2')
    [ -d "$folder" ] || { echo "later.sh: $2 was never started" >&2; exit 1; }
    flock "$folder/lock" true
    cat "$folder/log"
    ended=$(cat "$folder/ended" 2> /dev/null || echo 'killed')
    echo "$2: $ended"
    [[ $ended == 'exit code 0 '* ]] || { echo "::error::$2 failed: $ended"; exit 1; }
    ;;
  *) usage ;;
esac
