#!/usr/bin/env bash
# Publishes a release in the public releases repository (GATE-RELEASES) and points its update
# manifest at it.
#
#   krnl/tools/release-publish.sh TAG TITLE NOTES_FILE DIR
#
# DIR holds the release's files as release-assets.mjs (the desktop app's) or krnld-assets.mjs
# (krnld's) laid them out and checked them, its manifest among them: app.json for a tag app-vX.Y.Z,
# krnld.json for krnld-vX.Y.Z. GH_TOKEN must be a token that may write the releases repository's
# contents (the repository secret KRNL_RELEASES_TOKEN), as this repository's own token reaches only
# this repository. The workflows use a shared publish concurrency group, so their writes to the
# releases repository do not overlap.
#
# 1. Never back to an older version: refuse when the update channel offers a newer one.
# 2. The release TAG is made there, on its main, holding every file in DIR: the app's is the
#    repository's latest release, krnld's never is. Its files go up to a draft, which no one but the
#    repository's writers sees, and the draft is then published whole. A published release is never
#    replaced or deleted: when TAG is already there (a re-run after a later step failed) it must hold
#    these very files, its manifest differing at most in pub_date, or nothing is changed.
# 3. Every file of TAG is downloaded from the public address an installed app would use, with no
#    token, and must have the bytes published. The app tag must also be latest, and its three
#    latest download links must match their versioned installers. The downloads run side by side, and
#    every one must pass before step 4.
# 4. One GitHub Contents API commit replaces the manifest at updates/<manifest> on main. Clients
#    can read the whole previous or replacement file throughout. The legacy release asset stays
#    available to installs that still use it.
set -euo pipefail

RELEASES_REPO=${RELEASES_REPO:-KRNL-Studio/krnl-os-releases}

[ $# -eq 4 ] || { echo "usage: release-publish.sh TAG TITLE NOTES_FILE DIR" >&2; exit 2; }
tag=$1 title=$2 notes=$3 dir=$4
fail() { echo "release-publish: $*" >&2; exit 1; }
case "$tag" in
  app-v*) manifest=app.json latest=true ;;
  krnld-v*) manifest=krnld.json latest=false ;;
  *) fail "$tag is neither app-vX.Y.Z nor krnld-vX.Y.Z" ;;
esac
[[ "${tag#*-v}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "$tag does not end in a version X.Y.Z"
[ -n "${GH_TOKEN:-}" ] || fail "GH_TOKEN is not set: the repository secret KRNL_RELEASES_TOKEN is missing"
[ -f "$dir/$manifest" ] || fail "$dir has no $manifest"
[ -z "$(find "$dir" -mindepth 1 ! -type f)" ] || fail "$dir holds something other than files"
version=$(jq -r .version "$dir/$manifest")
[ "$version" = "${tag#*-v}" ] || fail "$manifest is for version $version, not ${tag#*-v}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
repo="repos/$RELEASES_REPO"
releases_url="https://github.com/$RELEASES_REPO/releases"
base="$releases_url/download"
channel="$repo/contents/updates/$manifest"
channel_url="https://raw.githubusercontent.com/$RELEASES_REPO/refs/heads/main/updates/$manifest"

# GET from GitHub's API, printing the answer. Returns 4 when GitHub says 404, and fails on any other
# error, so a check never takes an error for "not there". Call it as `x=$(get P) || absent`.
get() {
  if gh api "$1" 2> "$work/err"; then return 0; fi
  grep -q 'HTTP 404' "$work/err" && return 4
  cat "$work/err" >&2
  echo "release-publish: GitHub did not answer GET $1" >&2
  return 1
}
absent() { local rc=$?; [ "$rc" -eq 4 ] || exit 1; }
# A release's asset named $2 in the release JSON $1, by ID, or nothing.
asset_id() { jq -r --arg n "$2" '.assets[] | select(.name == $n) | .id' <<< "$1"; }
# Downloads asset $1 to file $2.
download() { gh api -H 'Accept: application/octet-stream' "$repo/releases/assets/$1" > "$2"; }
# If GitHub applied a rename but the reply was lost, the asset's ID is still the same.
rename_update_asset() {
  local id=$1 name=$2 state
  if gh api -X PATCH "$repo/releases/assets/$id" -f name="$name" > /dev/null; then return 0; fi
  state=$(get "$repo/releases/tags/updates") || return 1
  [ "$(asset_id "$state" "$name")" = "$id" ]
}

# The manifest offered at the end: DIR's, or on a re-run the one already published with TAG.
cp "$dir/$manifest" "$work/manifest"

# 1. What the channel offers now, and the newest published release of this product.
newer() { [ "$1" != "$version" ] && [ "$(printf '%s\n%s\n' "$1" "$version" | sort -V | tail -n1)" = "$1" ]; }
prefix=${tag%%-v*}-v
previous="$manifest.prev"
updates=$(get "$repo/releases/tags/updates") || { absent; updates=; }
offered_id=
if [ -n "$updates" ]; then
  offered_id=$(asset_id "$updates" "$manifest")
  if [ -z "$offered_id" ]; then
    offered_id=$(asset_id "$updates" "$previous")
    if [ -n "$offered_id" ]; then
      rename_update_asset "$offered_id" "$manifest" || fail "could not restore $previous on updates"
    fi
  fi
fi
newest=$(gh api --paginate "$repo/releases" --jq ".[] | select(.draft | not) | .tag_name" | sed -n "s/^$prefix\([0-9]*\.[0-9]*\.[0-9]*\)\$/\1/p" | sort -V | tail -n1)
if [ -n "$newest" ] && newer "$newest"; then
  fail "$prefix$newest is already published, newer than $version: nothing is changed"
fi
if [ -n "$offered_id" ]; then
  download "$offered_id" "$work/legacy"
  offered=$(jq -er .version "$work/legacy")
  if newer "$offered"; then
    fail "the legacy channel already offers $offered, newer than $version"
  fi
fi

# 2. The release.
published=$(get "$repo/releases/tags/$tag") || { absent; published=; }
if [ -n "$published" ]; then
  # Every file but the manifest by GitHub's sha256 digest, and the manifest but for its pub_date.
  (cd "$dir" && for f in *; do [ "$f" = "$manifest" ] || printf '%s sha256:%s\n' "$f" "$(sha256sum "$f" | cut -d' ' -f1)"; done) | LC_ALL=C sort > "$work/want"
  jq -r --arg m "$manifest" '.assets[] | select(.name != $m) | "\(.name) \(.digest)"' <<< "$published" | LC_ALL=C sort > "$work/have"
  if ! cmp -s "$work/want" "$work/have"; then
    echo "$tag is already in $RELEASES_REPO with other files:" >&2
    diff "$work/want" "$work/have" >&2 || true
    fail "a published release is never replaced"
  fi
  id=$(asset_id "$published" "$manifest")
  [ -n "$id" ] || fail "$tag is already in $RELEASES_REPO without $manifest; a published release is never replaced"
  download "$id" "$work/manifest"
  # One JSON object with a date the updaters read, the same as DIR's but for that date.
  [ "$(jq -s 'length' "$work/manifest")" = 1 ] || fail "$tag's published $manifest is not one JSON value"
  date -d "$(jq -er .pub_date "$work/manifest")" > /dev/null || fail "$tag's published $manifest has no date the updaters read"
  jq -S 'del(.pub_date)' "$work/manifest" > "$work/published.json"
  jq -S 'del(.pub_date)' "$dir/$manifest" > "$work/ours.json"
  cmp -s "$work/published.json" "$work/ours.json" ||
    fail "$tag is already in $RELEASES_REPO with another $manifest; a published release is never replaced"
  echo "$tag is already in $RELEASES_REPO with these very files"
else
  # A draft for TAG already (a person's, or one an earlier run left when an answer was lost) is left
  # alone, as it may be published at any moment: someone looks at it first.
  drafts=$(gh api --paginate "$repo/releases" --jq ".[] | select(.draft and .tag_name == \"$tag\") | .html_url")
  [ -z "$drafts" ] || fail "$RELEASES_REPO already has a draft for $tag, left as it is: delete or publish it by hand ($drafts)"
  gh release create "$tag" "$dir"/* --repo "$RELEASES_REPO" --draft --target main --title "$title" --notes-file "$notes"
  id=$(gh api --paginate "$repo/releases" --jq ".[] | select(.draft and .tag_name == \"$tag\") | .id")
  [[ "$id" =~ ^[0-9]+$ ]] || fail "expected one draft for $tag, found: $id"
  # If the answer is lost, what GitHub did is read back rather than guessed: a release that may be
  # public is never deleted.
  if ! gh api -X PATCH "$repo/releases/$id" -F draft=false -f make_latest="$latest" > /dev/null; then
    state=$(get "$repo/releases/$id") || fail "could not read back release $id after publishing it"
    [ "$(jq -r .draft <<< "$state")" = false ] || fail "release $id for $tag is still a draft; nothing is public"
  fi
  echo "published $tag in $RELEASES_REPO"
fi

# 3 and 4: as the public sees them. CDN caches can take a minute or two to show a new file.
public() {
  local name=$1 file=$2 expected actual i got
  expected=$(sha256sum < "$file")
  got=$(mktemp "$work/got.XXXXXX")
  for i in $(seq 40); do
    if curl -q -fsL -o "$got" "$name" 2> /dev/null; then
      actual=$(sha256sum < "$got")
      if [ "$actual" = "$expected" ]; then rm -f "$got"; return 0; fi
    fi
    [ "$i" = 1 ] && echo "waiting for $name"
    sleep 15
  done
  fail "$name did not download as published within 10 minutes"
}
# `public` for several files at once: one after another they took over six minutes of a release.
# all_public waits for every check started since it last ran, and stops the release if any failed.
checks=()
check() { public "$@" & checks+=("$!"); }
all_public() {
  local pid failed=
  for pid in "${checks[@]}"; do wait "$pid" || failed=1; done
  checks=()
  [ -z "$failed" ] || exit 1
}
for f in "$dir"/*; do
  if [ "$(basename "$f")" = "$manifest" ]; then
    check "$base/$tag/$manifest" "$work/manifest"
  else
    check "$base/$tag/$(basename "$f")" "$f"
  fi
done
all_public
echo "every file of $tag downloads from $base/$tag/ as published"
if [ "$latest" = true ]; then
  latest_tag=$(curl -q -fsL "https://api.github.com/$repo/releases/latest" | jq -er .tag_name) ||
    fail "could not read the public latest release"
  [ "$latest_tag" = "$tag" ] || fail "the public latest release is $latest_tag, expected $tag"
  suffixes=(universal.dmg amd64.deb amd64.AppImage)
  # A release with Windows in it has its installer under a stable name too (krnl-release.yml).
  [ ! -e "$dir/krnl-os_${version}_x64-setup.exe" ] || suffixes+=(x64-setup.exe)
  for suffix in "${suffixes[@]}"; do
    check "$releases_url/latest/download/krnl-os_$suffix" "$dir/krnl-os_${version}_$suffix"
  done
  all_public
  echo "the latest downloads (${suffixes[*]}) match $tag's installers by SHA-256"
fi

# 4. Replace the file in one commit. The old SHA is a precondition so a stale publisher cannot
# overwrite another publisher's manifest. If the response is lost, read back the bytes.
current=$(get "$channel?ref=main") || { absent; current=; }
sha=
if [ -n "$current" ]; then
  sha=$(jq -er .sha <<< "$current")
  jq -er .content <<< "$current" | tr -d '\n' | base64 -d > "$work/offered"
  offered=$(jq -er .version "$work/offered")
  if newer "$offered"; then
    fail "the update channel already offers $offered, newer than $version"
  fi
fi
if [ -z "$sha" ] || ! cmp -s "$work/offered" "$work/manifest"; then
  jq -n --arg message "Offer $tag to installed clients" --arg sha "$sha" \
    --arg content "$(base64 -w0 "$work/manifest")" \
    '{message: $message, branch: "main", content: $content} + (if $sha == "" then {} else {sha: $sha} end)' > "$work/request"
  if ! gh api -X PUT "$channel" --input "$work/request" > /dev/null; then
    state=$(get "$channel?ref=main") || fail "could not switch $channel_url"
    jq -er .content <<< "$state" | tr -d '\n' | base64 -d > "$work/readback"
    cmp -s "$work/readback" "$work/manifest" || fail "could not switch $channel_url"
  fi
fi
public "$channel_url" "$work/manifest"
echo "$channel_url is this release's"
