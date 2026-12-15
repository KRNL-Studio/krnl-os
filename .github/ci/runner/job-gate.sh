#!/usr/bin/env bash
# The job-started hook of every self-hosted runner (ACTIONS_RUNNER_HOOK_JOB_STARTED). It runs before
# any step, from the runner's own copy, so a workflow cannot change it.
#
# A pull request runs the workflow files from its own branch. One from a fork could remove the guards
# in .github/workflows and so reach this machine, its build caches and its network. Refuse it here,
# along with every event the workflows do not use (check-runner-cost.py EVENTS).
#
# The Linux guests get this file from ci-runner.py and then run job-start.sh beside it. On the Mac,
# set ACTIONS_RUNNER_HOOK_JOB_STARTED to this file in the runner's .env.
set -euo pipefail

repo=KRNL-Studio/krnl-os

refuse() {
  echo "krnl-ci: $1. This runner takes jobs for $repo pushes, schedules, manual runs and its own pull requests." >&2
  exit 1
}

[ "${GITHUB_REPOSITORY:-}" = "$repo" ] || refuse "refusing a job for ${GITHUB_REPOSITORY:-an unknown repository}"

case "${GITHUB_EVENT_NAME:-}" in
  push | schedule | workflow_dispatch | pull_request) ;;
  *) refuse "refusing the ${GITHUB_EVENT_NAME:-unknown} event" ;;
esac

# Read the payload for every event, not only for one named pull_request: if the event's name were ever
# wrong, a payload that carries a fork's pull request is still refused.
head=$(python3 -I -c '
import json, sys
event = json.load(open(sys.argv[1]))
print((((event.get("pull_request") or {}).get("head") or {}).get("repo") or {}).get("full_name") or "")
' "${GITHUB_EVENT_PATH:?}") || refuse "cannot read the event"
if [ "$GITHUB_EVENT_NAME" = pull_request ]; then
  [ "$head" = "$repo" ] || refuse "refusing a pull request from ${head:-a deleted fork}"
elif [ -n "$head" ] && [ "$head" != "$repo" ]; then
  refuse "refusing a $GITHUB_EVENT_NAME job whose event carries a pull request from $head"
fi

next="$(dirname "$0")/job-start.sh"
if [ -e "$next" ]; then
  exec "$next"
fi
