#!/usr/bin/env bash
# The job-started hook of every self-hosted runner (ACTIONS_RUNNER_HOOK_JOB_STARTED). It runs before
# any step, from the runner's own copy, so a workflow cannot change it.
#
# A pull request runs the workflow files from its own branch. One from a fork could remove the guards
# in .github/workflows and so reach this machine, its build caches and its network. Refuse it here,
# along with every event the workflows do not use (check-runner-cost.py EVENTS).
#
# A failed hook does not stop a job. The runner adds this hook as the job's first step and then runs
# every later step whose `if:` allows it, `if: always()` and `if: failure()` included. So a refusal ends
# the job itself: it kills the Runner.Worker process that runs this hook, before that process can start
# another step. The runner's listener then reports the job failed. A listener started with --once (the
# Linux guests) exits and the guest switches off. A long-lived listener (the Mac) waits for the next job.
#
# The Linux guests get this file from ci-runner.py and then run job-start.sh beside it. On the Mac,
# set ACTIONS_RUNNER_HOOK_JOB_STARTED to this file in the runner's .env.
set -euo pipefail

# A cancelled job's runner sends this hook SIGINT, then SIGTERM, and kills it only 10 seconds later.
# Ignore the first two, so that a cancel cannot end the hook between a refusal and the job's end and
# let the job's later steps run. They are restored before job-start.sh, which may wait for a slot.
trap '' INT TERM

repo=KRNL-Studio/krnl-os

# The nearest parent process named Runner.Worker, found by walking up from this hook.
worker_pid() {
  local pid=$PPID name depth=0
  while [ "$pid" -gt 1 ] && [ "$depth" -lt 32 ]; do
    name=$(ps -o comm= -p "$pid") || return 1
    name=${name%"${name##*[![:space:]]}"}
    # macOS gives the program's path, Linux its name.
    if [ "${name##*/}" = Runner.Worker ]; then
      echo "$pid"
      return 0
    fi
    pid=$(ps -o ppid= -p "$pid") || return 1
    pid=${pid//[[:space:]]/}
    depth=$((depth + 1))
  done
  return 1
}

# True once the process has ended. One that has ended but not been reaped yet counts.
ended() {
  kill -0 "$1" 2>/dev/null || return 0
  case "$(ps -o stat= -p "$1")" in
    Z*) return 0 ;;
  esac
  return 1
}

# The job's own log of this step is never uploaded once its worker is gone. On Linux, the runner's
# listener adds what its worker wrote to stderr to the failed job, so write the reason there. It must
# not block: nothing may delay the stop.
tell_listener() {
  [ -n "$1" ] && [ -e "/proc/$1/fd/2" ] || return 0
  python3 -I -c '
import os, sys
try:
    fd = os.open(sys.argv[1], os.O_WRONLY | os.O_APPEND | os.O_NONBLOCK)
    os.write(fd, sys.argv[2].encode() + b"\n")
except OSError:
    pass
' "/proc/$1/fd/2" "$2"
}

stop_job() {
  local worker='' attempt=0
  # Nothing here may end the hook early. Once the worker is gone, nobody reads this hook's output.
  set +e
  trap '' PIPE
  worker=$(worker_pid)
  tell_listener "$worker" "$1"
  if [ -n "$worker" ] && kill -KILL "$worker"; then
    logger -t krnl-ci "$1" 2>/dev/null
    while [ "$attempt" -lt 50 ]; do
      ended "$worker" && return 0
      sleep 0.1
      attempt=$((attempt + 1))
    done
  fi
  # The job may still run. End everything that could run it: a Linux guest is switched off, as it
  # would be after the job. Then end this hook's process group, which holds the runner that started
  # it (launchd starts the Mac's runner again).
  echo "krnl-ci: COULD NOT STOP THIS JOB: no Runner.Worker ${worker:+($worker) }ended among this hook's parents. Stopping the runner instead." >&2 || true
  logger -t krnl-ci "could not stop a refused job; stopping the runner. $1" 2>/dev/null
  if [ "$(uname -s)" = Linux ]; then
    sudo -n systemctl poweroff --force --force || true
  fi
  kill -KILL 0
}

refuse() {
  local message
  set +e
  trap - EXIT
  message="krnl-ci: $1. This runner takes jobs for $repo pushes, schedules, manual runs and its own pull requests. Stopping the job."
  echo "$message" >&2
  stop_job "$message"
  exit 1
}

# Any other way out before a decision, such as a missing variable, is a refusal too.
trap 'refuse "the gate failed before it decided"' EXIT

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

trap - EXIT INT TERM
next="$(dirname "$0")/job-start.sh"
if [ -e "$next" ]; then
  exec "$next"
fi
