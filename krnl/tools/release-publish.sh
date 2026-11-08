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
# this repository.
#
# 1. The release TAG is made there, on its main, holding every file in DIR: the app's is the
#    repository's latest release, krnld's never is. A release is never replaced: when TAG is already
#    there it must hold exactly these files, byte for byte (a re-run after a later step failed), or
#    nothing is changed.
# 2. The manifest is put on `updates` (made, as a prerelease, if it is not there yet), replacing the
#    one there. That is the moment installed apps or krnlds are offered the release.
# 3. Every file is downloaded again from the public address an installed app would use, with no
#    token, and must have the bytes in DIR.
set -euo pipefail

RELEASES_REPO=${RELEASES_REPO:-KRNL-Studio/krnl-os-releases}

[ $# -eq 4 ] || { echo "usage: release-publish.sh TAG TITLE NOTES_FILE DIR" >&2; exit 2; }
tag=$1 title=$2 notes=$3 dir=$4
fail() { echo "release-publish: $*" >&2; exit 1; }
case "$tag" in
  app-v*) manifest=app.json latest=--latest ;;
  krnld-v*) manifest=krnld.json latest=--latest=false ;;
  *) fail "$tag is neither app-vX.Y.Z nor krnld-vX.Y.Z" ;;
esac
[[ "${tag#*-v}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "$tag does not end in a version X.Y.Z"
[ -n "${GH_TOKEN:-}" ] || fail "GH_TOKEN is not set: the repository secret KRNL_RELEASES_TOKEN is missing"
[ -f "$dir/$manifest" ] || fail "$dir has no $manifest"
[ -z "$(find "$dir" -mindepth 1 ! -type f)" ] || fail "$dir holds something other than files"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Each file's name and sha256, sorted, as GitHub lists a release's assets ("sha256:<hex>").
(cd "$dir" && for f in *; do printf '%s sha256:%s\n' "$f" "$(sha256sum "$f" | cut -d' ' -f1)"; done) | LC_ALL=C sort > "$work/want"
cut -d' ' -f1 "$work/want"

# Never back to an older version: neither a tag older than what `updates` offers nor a re-run of an
# old tag's release changes anything. Read through the API, as a download address can lag.
version=$(jq -r .version "$dir/$manifest")
[ "$version" = "${tag#*-v}" ] || fail "$manifest is for version $version, not ${tag#*-v}"
if gh release view updates --repo "$RELEASES_REPO" > /dev/null 2>&1 &&
  gh api "repos/$RELEASES_REPO/releases/tags/updates" --jq '.assets[].name' | grep -qxF "$manifest"; then
  gh release download updates --repo "$RELEASES_REPO" --pattern "$manifest" --dir "$work/offered"
  offered=$(jq -r .version "$work/offered/$manifest")
  if [ "$offered" != "$version" ] && [ "$(printf '%s\n%s\n' "$offered" "$version" | sort -V | tail -n1)" = "$offered" ]; then
    fail "updates already offers $offered, newer than $version: nothing is changed"
  fi
  echo "updates offers $offered now"
fi

# 1. The release.
if gh release view "$tag" --repo "$RELEASES_REPO" > /dev/null 2>&1; then
  gh api "repos/$RELEASES_REPO/releases/tags/$tag" --jq '.assets[] | "\(.name) \(.digest)"' | LC_ALL=C sort > "$work/have"
  if ! cmp -s "$work/want" "$work/have"; then
    echo "$tag is already in $RELEASES_REPO with other files:" >&2
    diff "$work/want" "$work/have" >&2 || true
    fail "a release is never replaced"
  fi
  echo "$tag is already in $RELEASES_REPO with these very files"
else
  # gh uploads the files to a draft and publishes it once all are there, so no one sees a release
  # with some of its files.
  gh release create "$tag" "$dir"/* --repo "$RELEASES_REPO" --target main --title "$title" --notes-file "$notes" "$latest"
  echo "published $tag in $RELEASES_REPO"
fi

# 2. `updates`, a prerelease, so the repository's latest release stays the app's newest. The app's
# and krnld's release may run at once, and only one of them makes it.
if ! gh release view updates --repo "$RELEASES_REPO" > /dev/null 2>&1; then
  gh release create updates --repo "$RELEASES_REPO" --target main --prerelease --latest=false --title "Updates" \
    --notes "What installed KRNL OS apps (app.json) and krnlds (krnld.json) read: each names the newest release's files and their signatures." ||
    gh release view updates --repo "$RELEASES_REPO" > /dev/null
fi
# Replacing an asset deletes the old one first, so for a moment there is none, and an app looking
# then finds no update and looks again later.
gh release upload updates "$dir/$manifest" --repo "$RELEASES_REPO" --clobber
echo "updates now offers $tag ($manifest)"

# 3. As the public sees it. A download address answers with a redirect to GitHub's file store, and a
# new file there can take a minute or two to show (the manifest on `updates` took 75 seconds when
# this was tried, 8 Nov 2026).
base="https://github.com/$RELEASES_REPO/releases/download"
check() {
  local name
  for f in "$dir"/*; do
    name=$(basename "$f")
    curl -fsL -o "$work/got" "$base/$tag/$name" 2> /dev/null && cmp -s "$work/got" "$f" || { echo "$base/$tag/$name is not yet the file published"; return 1; }
  done
  curl -fsL -o "$work/got" "$base/updates/$manifest" 2> /dev/null && cmp -s "$work/got" "$dir/$manifest" || { echo "$base/updates/$manifest is not yet ours"; return 1; }
}
for _ in $(seq 40); do
  if check; then
    echo "every file of $tag downloads from $base/$tag/ as published, and $base/updates/$manifest is this release's"
    exit 0
  fi
  sleep 15
done
fail "the files did not download as published within 10 minutes"
