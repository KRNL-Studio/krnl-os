#!/usr/bin/env bash
set -euo pipefail

[ "$#" = 2 ] && [[ "$1" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$2" =~ ^[0-9]+$ ]] ||
  { echo "usage: cleanup.sh OWNER/REPO RUN_ID" >&2; exit 2; }
repo=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
versions="orgs/${repo%/*}/packages/container/${repo#*/}-staging/versions"
run_id=$2

# Keep untagged versions and any version shared with another run. Include every attempt of this run.
ids=$(gh api --paginate "$versions" --jq \
  ".[] | select(.metadata.container.tags | length > 0 and all(startswith(\"$run_id-\"))) | .id")
# GitHub can refuse one. Delete the rest all the same, and fail naming the ones left.
left=()
for id in $ids; do
  if gh api -X DELETE "$versions/$id"; then
    echo "Deleted staging version $id for run $run_id"
  else
    left+=("$id")
  fi
done
[ "${#left[@]}" = 0 ] || { echo "GitHub did not delete these staging versions: ${left[*]}" >&2; exit 1; }
