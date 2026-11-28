#!/usr/bin/env bash
set -euo pipefail

[ "$#" = 2 ] && [[ "$1" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$2" =~ ^[0-9]+$ ]] ||
  { echo "usage: cleanup.sh OWNER/REPO RUN_ID" >&2; exit 2; }
repo=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
versions="orgs/${repo%/*}/packages/container/${repo#*/}-release-staging/versions"
run_id=$2

# Keep untagged versions and any version shared with another run. Include every attempt of this run.
ids=$(gh api --paginate "$versions" --jq \
  ".[] | select(.metadata.container.tags | length > 0 and all(startswith(\"$run_id-\"))) | .id")
for id in $ids; do
  gh api -X DELETE "$versions/$id"
  echo "Deleted staging version $id for run $run_id"
done
