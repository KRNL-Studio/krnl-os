#!/usr/bin/env bash
# Publishes a release in the public releases repository (GATE-RELEASES) and points its rolling
# `updates` release at it.
#
#   krnl/tools/release-publish.sh TAG TITLE NOTES_FILE DIR
#
# DIR holds the release's files as release-assets.mjs (the desktop app's) or krnld-assets.mjs
# (krnld's) laid them out and checked them, its manifest among them: app.json for a tag app-vX.Y.Z,
# krnld.json for krnld-vX.Y.Z. GH_TOKEN must be a token that may write the releases repository's
# contents (the repository secret KRNL_RELEASES_TOKEN), as this repository's own token reaches only
# this repository. The workflows run one publish of each product at a time (their publish jobs'
# concurrency), so nothing below races another release of the same product.
#
# 1. Never back to an older version: when `updates` already offers a newer one, nothing is changed.
# 2. The release TAG is made there, on its main, holding every file in DIR: the app's is the
#    repository's latest release, krnld's never is. Its files go up to a draft, which no one but the
#    repository's writers sees, and the draft is then published whole. A published release is never
#    replaced or deleted: when TAG is already there (a re-run after a later step failed) it must hold
#    these very files, its manifest differing at most in pub_date, or nothing is changed.
# 3. Every file of TAG is downloaded from the public address an installed app would use, with no
#    token, and must have the bytes published.
# 4. The manifest is put on `updates` (made, as a prerelease, if it is not there yet), in place of
#    the one there. That is the moment installed apps or krnlds are offered the release. Then it is
#    downloaded from its public address in the same way.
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
base="https://github.com/$RELEASES_REPO/releases/download"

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

# 1. What `updates` offers now, and the newest release of this product published here, which is
# what `updates` offers unless a run failed between publishing and switching it.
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
  download "$offered_id" "$work/offered"
  offered=$(jq -r .version "$work/offered")
  if newer "$offered"; then
    fail "updates already offers $offered, newer than $version: nothing is changed"
  fi
  echo "updates offers $offered now"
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

# 3 and 4: as the public sees them. A download address answers with a redirect to GitHub's file store,
# and a new file there can take a minute or two to show (the manifest on `updates` took 75 seconds
# when this was tried, 8 Nov 2026).
public() {
  local name=$1 file=$2 i
  for i in $(seq 40); do
    if curl -fsL -o "$work/got" "$base/$name" 2> /dev/null && cmp -s "$work/got" "$file"; then return 0; fi
    [ "$i" = 1 ] && echo "waiting for $base/$name"
    sleep 15
  done
  fail "$base/$name did not download as published within 10 minutes"
}
for f in "$dir"/*; do
  if [ "$(basename "$f")" = "$manifest" ]; then
    public "$tag/$manifest" "$work/manifest"
  else
    public "$tag/$(basename "$f")" "$f"
  fi
done
echo "every file of $tag downloads from $base/$tag/ as published"

# 4. `updates`, a prerelease, so the repository's latest release stays the app's newest. The app's and
# krnld's release may run at once, and only one of them makes it.
if [ -z "$updates" ]; then
  gh release create updates --repo "$RELEASES_REPO" --target main --prerelease --latest=false --title "Updates" \
    --notes "What installed KRNL OS apps (app.json) and krnlds (krnld.json) read: each names the newest release's files and their signatures." ||
    echo "updates was made meanwhile"
fi
updates=$(get "$repo/releases/tags/updates")
# Stage the new manifest beside the old one. Keep the old asset under the aside name until the
# replacement is public, so a publisher stopped between renames can restore it on its next run.
next="$manifest.next"
stale=$(asset_id "$updates" "$next")
[ -z "$stale" ] || gh api -X DELETE "$repo/releases/assets/$stale"
mkdir "$work/next"
cp "$work/manifest" "$work/next/$next"
gh release upload updates "$work/next/$next" --repo "$RELEASES_REPO"
updates=$(get "$repo/releases/tags/updates")
next_id=$(asset_id "$updates" "$next")
old_id=$(asset_id "$updates" "$manifest")
[[ "$next_id" =~ ^[0-9]+$ ]] || fail "the upload of $next is not on updates"
if [ -n "$old_id" ]; then
  stale=$(asset_id "$updates" "$previous")
  [ -z "$stale" ] || gh api -X DELETE "$repo/releases/assets/$stale"
  rename_update_asset "$old_id" "$previous" || fail "could not rename $manifest to $previous on updates"
fi
if ! rename_update_asset "$next_id" "$manifest"; then
  [ -z "$old_id" ] || rename_update_asset "$old_id" "$manifest" || true
  fail "could not rename $next to $manifest on updates"
fi
echo "updates now offers $tag ($manifest)"
public "updates/$manifest" "$work/manifest"
[ -z "$old_id" ] || gh api -X DELETE "$repo/releases/assets/$old_id"
echo "$base/updates/$manifest is this release's"
