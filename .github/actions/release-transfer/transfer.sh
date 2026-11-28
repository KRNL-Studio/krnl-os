#!/usr/bin/env bash
set -euo pipefail

repo="ghcr.io/$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')-release-staging"
path=$TRANSFER_PATH
[[ "$path" = /* ]] || path="$GITHUB_WORKSPACE/$path"
work=$(mktemp -d "${RUNNER_TEMP:?}/release-transfer.XXXXXX")
trap 'rm -rf "$work"' EXIT
config="$work/registry.json"
# Use a file inside the job's temporary directory, away from native credential helpers.
python3 -I -c 'import base64,json,os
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
  digest=$(python3 -I -c 'import json,sys; print(json.load(sys.stdin)["digest"])' <<< "$result")
  [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
  echo "digest=$digest" >> "$GITHUB_OUTPUT"
  echo "$repo:$tag ($repo@$digest)"
else
  [[ "$TRANSFER_DIGEST" =~ ^sha256:[a-f0-9]{64}$ ]]
  ref="$repo@$TRANSFER_DIGEST"
  # Read the manifest and one blob. The manifest cannot choose a local path to write.
  oras manifest fetch --registry-config "$config" "$ref" > "$work/manifest.json"
  verify_digest "$work/manifest.json" "$TRANSFER_DIGEST"
  blob=$(python3 -I -c 'import json,sys
layers = json.load(sys.stdin)["layers"]
assert len(layers) == 1
print(layers[0]["digest"])' < "$work/manifest.json")
  [[ "$blob" =~ ^sha256:[a-f0-9]{64}$ ]]
  oras blob fetch --registry-config "$config" --output "$work/files.tar" "$repo@$blob"
  verify_digest "$work/files.tar" "$blob"
  python3 -I "$(dirname "$0")/unpack.py" "$work/files.tar" "$path"
  echo "Restored $ref to $path"
fi
