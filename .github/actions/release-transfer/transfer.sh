#!/usr/bin/env bash
set -euo pipefail

repo="ghcr.io/$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')-release-staging"
python=python3
here=$(dirname "$0")
path=$TRANSFER_PATH
# On a Windows runner this runs in Git's bash, where the runner's paths are Windows paths (D:\a\...).
# They become bash's own (/d/a/...) for tar and mktemp; bash turns them back for oras and Python.
# Windows has no python3, only python, whose output lines end in \r\n: the \r is dropped from
# each value read back. Linux and the Mac never take this branch.
if [ "${RUNNER_OS:-}" = Windows ]; then
  python=python
  here=$(cygpath -u "$GITHUB_ACTION_PATH")
  path=$(cygpath -u "$path")
  RUNNER_TEMP=$(cygpath -u "$RUNNER_TEMP")
  GITHUB_WORKSPACE=$(cygpath -u "$GITHUB_WORKSPACE")
fi
[[ "$path" = /* ]] || path="$GITHUB_WORKSPACE/$path"
work=$(mktemp -d "${RUNNER_TEMP:?}/release-transfer.XXXXXX")
trap 'rm -rf "$work"' EXIT
config="$work/registry.json"
# Use a file inside the job's temporary directory, away from native credential helpers.
"$python" -I -c 'import base64,json,os
auth = base64.b64encode((os.environ["GITHUB_ACTOR"] + ":" + os.environ["REGISTRY_TOKEN"]).encode()).decode()
print(json.dumps({"auths": {"ghcr.io": {"auth": auth}}}))' > "$config"
unset REGISTRY_TOKEN

verify_digest() {
  local actual
  actual=$(openssl dgst -sha256 -r "$1")
  [ "sha256:${actual%% *}" = "$2" ] || { echo "Digest mismatch for $1"; exit 1; }
}

if [ -n "$TRANSFER_NAME" ]; then
  [[ "$TRANSFER_NAME" =~ ^[a-z0-9_-]+$ && -z "$TRANSFER_DIGEST" ]]
  tag="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$TRANSFER_NAME"
  # The installers are already compressed. The outer tar keeps the directory layout.
  COPYFILE_DISABLE=1 tar -cf "$work/files.tar" -C "$path" .
  echo "$TRANSFER_NAME: $(wc -c < "$work/files.tar" | tr -d ' ') bytes staged"
  cd "$work"
  # Give each handoff its own manifest so cleaning one run cannot delete another run's tags.
  result=$(oras push --registry-config "$config" --format json \
    --annotation "studio.krnl.release-staging=$tag" \
    --annotation "org.opencontainers.image.source=$GITHUB_SERVER_URL/$GITHUB_REPOSITORY" \
    "$repo:$tag" files.tar)
  digest=$("$python" -I -c 'import json,sys; print(json.load(sys.stdin)["digest"])' <<< "$result" | tr -d '\r')
  [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
  echo "digest=$digest" >> "$GITHUB_OUTPUT"
  echo "$repo:$tag ($repo@$digest)"
else
  [[ "$TRANSFER_DIGEST" =~ ^sha256:[a-f0-9]{64}$ ]]
  ref="$repo@$TRANSFER_DIGEST"
  # Read the manifest and one blob. The manifest cannot choose a local path to write.
  oras manifest fetch --registry-config "$config" "$ref" > "$work/manifest.json"
  verify_digest "$work/manifest.json" "$TRANSFER_DIGEST"
  blob=$("$python" -I -c 'import json,sys
layers = json.load(sys.stdin)["layers"]
assert len(layers) == 1
print(layers[0]["digest"])' < "$work/manifest.json" | tr -d '\r')
  [[ "$blob" =~ ^sha256:[a-f0-9]{64}$ ]]
  oras blob fetch --registry-config "$config" --output "$work/files.tar" "$repo@$blob"
  verify_digest "$work/files.tar" "$blob"
  "$python" -I "$here/unpack.py" "$work/files.tar" "$path"
  echo "Restored $ref to $path"
fi
