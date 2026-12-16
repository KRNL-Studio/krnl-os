#!/usr/bin/env bash
# The job-started hook of every self-hosted runner (ACTIONS_RUNNER_HOOK_JOB_STARTED). It runs before
# any step, from the runner's own copy, so a workflow cannot change it.
#
# A pull request runs the workflow files from its own branch. One from a fork could remove the guards
# in .github/workflows and so reach this machine, its build caches and its network. Refuse it here,
# along with every event the workflows do not use (check-runner-cost.py EVENTS).
#
# Each runner's role is in the file krnl-ci-role beside this one, and a runner without one takes no job.
# A `release` runner holds release secrets. It takes only a push of a release tag (app-v* or krnld-v*)
# and a manual run on main, the refs only the owner can move. A workflow file on any other branch names
# any label it likes, so the rule must live here. A `build` runner takes the jobs described below.
#
# The runner gives this hook a fresh environment: the job's and the workflow's `env:` do not reach it.
#
# The Linux guests get this file and their role from ci-runner.py and then run job-start.sh beside it.
# On the Mac, set ACTIONS_RUNNER_HOOK_JOB_STARTED to this file's full path in the runner's .env, and
# write `build` to krnl-ci-role beside it, or `release` for a runner that signs (docs/release-runbook.md).
set -euo pipefail

repo=KRNL-Studio/krnl-os
here=$(dirname "$0")

refuse() {
  echo "krnl-ci: $1. This runner takes jobs for $repo pushes, schedules, manual runs and its own pull requests." >&2
  exit 1
}

refuse_release() {
  echo "krnl-ci: $1. This runner takes only a push of a release tag and a manual run on main of $repo." >&2
  exit 1
}

# A release tag as the repository's rules protect it: app-v or krnld-v and a version, with no slash.
release_tag() {
  [[ $1 =~ ^refs/tags/(app|krnld)-v[0-9A-Za-z.+-]+$ ]]
}

# The role file is found beside this file, so this file must be named by its full path.
case "$0" in
  /*) ;;
  *) refuse "this hook must be set by its full path" ;;
esac
[ -f "$here/krnl-ci-role" ] || refuse "this runner has no krnl-ci-role file beside its gate"
role=$(cat "$here/krnl-ci-role") || refuse "cannot read this runner's role"
case "$role" in
  build | release) ;;
  *) refuse "this runner's role is unknown" ;;
esac

[ "${GITHUB_REPOSITORY:-}" = "$repo" ] || refuse "refusing a job for ${GITHUB_REPOSITORY:-an unknown repository}"

case "${GITHUB_EVENT_NAME:-}" in
  push | schedule | workflow_dispatch | pull_request) ;;
  *) refuse "refusing the ${GITHUB_EVENT_NAME:-unknown} event" ;;
esac

# Read the payload for every event, not only for one named pull_request: if the event's name were ever
# wrong, a payload that carries a fork's pull request is still refused.
event=$(python3 -I -c '
import json, sys
event = json.load(open(sys.argv[1]))
head = (((event.get("pull_request") or {}).get("head") or {}).get("repo") or {}).get("full_name") or ""
ref = event.get("ref") if isinstance(event.get("ref"), str) else ""
for value in (head, ref):
    if "\n" in value:
        raise SystemExit(1)
print(head)
print(ref)
print("true" if event.get("deleted") is True else "false")
' "${GITHUB_EVENT_PATH:?}") || refuse "cannot read the event"
{ IFS= read -r head; IFS= read -r ref; IFS= read -r deleted; } <<< "$event"
if [ "$GITHUB_EVENT_NAME" = pull_request ]; then
  [ "$head" = "$repo" ] || refuse "refusing a pull request from ${head:-a deleted fork}"
elif [ -n "$head" ] && [ "$head" != "$repo" ]; then
  refuse "refusing a $GITHUB_EVENT_NAME job whose event carries a pull request from $head"
fi

# The ref a push or manual run is for, from the payload. The runner's own GITHUB_REF must agree.
if [ "$GITHUB_EVENT_NAME" = push ] || [ "$GITHUB_EVENT_NAME" = workflow_dispatch ]; then
  if [ -n "${GITHUB_REF:-}" ] && [ "$GITHUB_REF" != "$ref" ]; then
    refuse "the event's ref and GITHUB_REF differ"
  fi
fi

if [ "$role" = release ]; then
  case "$GITHUB_EVENT_NAME" in
    push)
      if ! release_tag "$ref" || [ "$deleted" != false ]; then
        refuse_release "refusing a push of ${ref:-an unknown ref}"
      fi
      ;;
    workflow_dispatch)
      [ "$ref" = refs/heads/main ] || refuse_release "refusing a manual run on ${ref:-an unknown ref}"
      ;;
    *) refuse_release "refusing the $GITHUB_EVENT_NAME event" ;;
  esac
elif [ -e "$here/drop-cache.sh" ] && {
  { [ "$GITHUB_EVENT_NAME" = push ] && release_tag "$ref"; } ||
    { [ "$GITHUB_EVENT_NAME" = workflow_dispatch ] && [ "$ref" = refs/heads/main ]; }
}; then
  # A Linux build guest building for a release, or for a manual run on main whose packages may be
  # signed: set the shared build cache aside first, so it is built only from what this job fetches.
  sudo -n "$here/drop-cache.sh" || refuse "cannot set the build cache aside for a release's build"
fi

next="$here/job-start.sh"
if [ -e "$next" ]; then
  exec "$next"
fi
