# Release KRNL OS 0.1.0

The release owner runs this from a clean source checkout. Use GitHub Actions for builds and an isolated Mac or macOS VM for the signed app checks. The app uses the login keychain's `default` profile even with a different `--db` path.

## 1. Settle the release scope and freeze the commit

The 0.1.0 release uses one device per profile. Check the release notes and upgrade guide against the candidate before freezing it. [Release notes](release-notes/0.1.0.md) · [Upgrade guide](upgrade-to-0.1.0.md)

```sh
source_repo=KRNL-Studio/krnl-os
releases_repo=KRNL-Studio/krnl-os-releases
version=0.1.0
app_tag=app-v$version
runner_tag=krnld-v$version
git fetch --no-tags origin main
release_sha=$(git rev-parse FETCH_HEAD)
test -z "$(git status --short)" && test "$(git rev-parse HEAD)" = "$release_sha"
node --test krnl/tools/check-release-version.test.mjs
node krnl/tools/check-release-version.mjs "$app_tag"
node krnl/tools/check-release-version.mjs "$runner_tag"
gh run list --repo "$source_repo" --commit "$release_sha" --limit 30
```

Expect a clean checkout, two prints of `0.1.0` and green required checks for that SHA. Releases always build with KRNL OS's own OAuth App and ignore any `KRNL_GITHUB_APP_CLIENT_ID` variable ([GitHub](github.md)). In **Actions**, check Core CI and Desktop smoke on the chosen SHA, including the Mac jobs. Core CI runs Mac and Windows on demand. If those jobs or Desktop smoke's Mac job have yet to pass on that SHA, use **Run workflow → main** on the relevant workflows and confirm the run SHA. Check Hub CI, side-by-side and the owner's release gates for the same candidate. If a required job was skipped or the SHA moved, stop and establish a green candidate.

## 2. Check credentials by name and the hosted site

The release secrets live in the GitHub environment `release` ([The release environment](#the-release-environment)). Add `KRNL_RELEASES_TOKEN` there just before release. Use an owner-provisioned fine-grained token with **Contents: Read and write** for the public releases repository. Record its expiry. The workflows check write access by creating and deleting a draft. The source repo's automatic token has access to the source repo.

```sh
gh secret list --repo "$source_repo" --env release
gh secret list --repo "$source_repo"
gh variable list --repo "$source_repo" --json name --jq '.[].name'
curl -fsSL https://os.krnl.studio/api/health | jq -e '.ok and .database == "ok" and (.commit | length == 40)'
curl -fsSL https://os.krnl.studio/api/health | jq -r .commit
node hub/scripts/smoke.mjs https://os.krnl.studio --kit
node --input-type=module -e 'import { manifestFor } from "./hub/scripts/kit-sign.mjs"; console.log(manifestFor("hub/public/agent").version)'
curl -fsSL https://os.krnl.studio/agent/kit.json | jq -r .version
```

Expect, in the `release` environment, the token name, `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_TEAM_ID`, `APPLE_API_KEY`, `APPLE_API_ISSUER`, `APPLE_API_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, and none of them among the repository's own secrets. Restore or renew any missing or expired item in the owner console. Check that **Enable Device Flow** is still ticked in KRNL OS's OAuth App settings. Keep these build inputs fixed from rehearsal through publication.

The health commit must match the chosen hosted deployment. The kit signature and all file hashes must pass. Compare the two kit versions when deploying the same checkout. The kit version is a content hash and the web version is a Git commit. The GitHub releases and their manifests carry the desktop and krnld version. If the web rollout needs a new deploy, use `npm run deploy` in `hub/` with the owner's approved credentials as described in [Go live](go-live.md), then repeat the checks. If the hosted kit stays on an earlier deploy by design, record its SHA and kit hash.

### The release environment

Every job that names a release secret reads it from the environment `release`: `releases-token`, `sign` and `publish` in both release workflows, and the desktop release's `apple` job. The repository policy fails a workflow in which any job names `TAURI_SIGNING_*`, `APPLE_*` or `KRNL_RELEASES_TOKEN` without `environment: release` (`.github/ci/check-runner-cost.py`). The Linux ones also run only on the `krnl-release` runner, which takes nothing but a release tag's push and a manual run on main ([Linux runners](#linux-runners)).

Set it up once, as the owner. GitHub cannot show a secret's value, so take each from VaultOS. The order keeps every release working at every step. These protections rest on the repository being public: on GitHub's Free plan a private repository has no required reviewers and no environment secrets.

0. Before the change that names the environment merges, install its runner code on the workstation ([`.github/ci/runner/README.md`](../.github/ci/runner/README.md)) and check `krnl-release-…` is idle under **Settings → Actions → Runners**. A tag pushed while the jobs name `krnl-release` and no such runner exists waits for one, and fails after a day.
1. **Settings → Environments → New environment**, named `release`. If a run has already created it, open it instead: a run that names an environment that does not exist creates it, with no protection rules, and its jobs still read the repository's secrets.
2. Under **Deployment protection rules**, tick **Required reviewers** and add the owner. Leave **Prevent self-review** off, as the owner pushes the tags. Untick **Allow administrators to bypass configured protection rules**. Save.
3. Under **Deployment branches and tags**, choose **Selected branches and tags**. Add a branch rule `main`, then tag rules `app-v*` and `krnld-v*`. Check the tag ruleset for `refs/tags/app-v*` and `refs/tags/krnld-v*` under **Settings → Rules → Rulesets**: it must restrict creations, updates and deletions, with no one but the owner able to bypass it. The release runner and this environment accept any commit a release tag points at, so moving a tag must be as hard as making one.
4. Add each secret to the environment with the value it has today: `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, `KRNL_RELEASES_TOKEN`, `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_TEAM_ID`, `APPLE_API_KEY`, `APPLE_API_ISSUER` and `APPLE_API_PRIVATE_KEY`. `gh secret set <name> --repo "$source_repo" --env release` reads the value from standard input. An environment's secret takes precedence over a repository secret of the same name, so while both exist the jobs that name the environment get the environment's, and the values are the same.
5. Check the release workflows on main name the environment (`grep -c 'environment: release' .github/workflows/krnl-release.yml .github/workflows/krnld-release.yml` gives 4 and 3). Wait until no release run started before that merge is still going, as its jobs read the repository's copies. Then delete those copies: `gh secret delete <name> --repo "$source_repo"` for each of the nine. From now on a tag on a commit whose workflows do not name the environment fails at `releases-token` (the workflow's message still says "repository secret"), and nothing is published, though its builds still run.
6. Check: `gh secret list --repo "$source_repo" --env release` lists the nine, and `gh secret list --repo "$source_repo"` lists none of them.

Every job of a tag run that names the environment then waits for the owner's approval under the run's **Review deployments**, and each is approved on its own, when it is ready: a desktop release asks four times (`releases-token` at once, `apple` after the Mac build, then `sign`, then `publish`) and a krnld release three times, over the hours the builds take. Stay on hand until `publish` is approved. A manual rehearsal from main waits too, for the Mac signing job. A rehearsal from any other branch cannot enter the environment: its Mac signing job is refused, so that run ends red and the Mac checks after it do not run. GitHub's documentation does not say whether such a job counts as failed or skipped. Rehearse from main. The workflow's header still says a manual run builds "the packages of any branch", which stays true for the builds.

`FLY_API_TOKEN` follows the same rule in its own environment, `krnl-cloud-core` ([Cloud deploy](cloud-deploy.md), step 8): create it with a required reviewer and only `main` allowed before the secret is added, and never add the token as a repository secret.

## 3. Rehearse the signed candidate

Open **Actions → Desktop release → Run workflow → main** and **Actions → krnld release → Run workflow → main**. These branch runs build and check the packages. The desktop Mac signing job should sign and notarise when its credentials are present, once the owner approves it under **Review deployments**. Publication and release-key signing run on the tag push.

### Linux runners

The Linux jobs run on guests on one workstation, one job per guest, each from a fresh copy of its Ubuntu image (`.github/ci/runner/`). The host registers each guest with GitHub for that one job only, so nothing a job can read in its guest lets anyone take the next job. Jobs that sign or publish run on their own guest, `krnl-release`, which takes only a release tag's push and a manual run on main, and has no build cache. A build guest building a release tag, or any manual run on main, sets its shared build cache aside first. Installing and rolling back the runner code is in [`.github/ci/runner/README.md`](../.github/ci/runner/README.md).

### Mac runner

The Mac jobs use the repository runner `krnl-mac` for release tags and manual rehearsals. Keep the Mac awake and Rohit logged in while the jobs run. Intel builds use the x86-64 Rust target and checks run under Rosetta. Signing uses a temporary keychain. The runner checks the DMG and both slices of the app. It skips launches and updater tests because installed apps use the login keychain. Run those checks on a disposable Mac or VM.

A workflow in any branch of this repository can target this runner. Only people with write access can push a branch here, and a pull request from a fork never reaches the runner: the release jobs skip one, and the runner refuses one itself through `.github/ci/runner/job-gate.sh`, which `ACTIONS_RUNNER_HOOK_JOB_STARTED` in `~/actions-runner-krnl/.env` must name by its full path. The gate takes no job without a role file beside it. To update the gate on `krnl-mac`, write the role first (the gate it has now ignores the file), then copy the new gate over the one `.env` names, from a checkout of main on the Mac's own account:

```sh
hook=$(sed -n 's/^ACTIONS_RUNNER_HOOK_JOB_STARTED=//p' ~/actions-runner-krnl/.env)
case "$hook" in /*) printf 'build\n' > "$(dirname "$hook")/krnl-ci-role" && install -m 755 .github/ci/runner/job-gate.sh "$hook" ;; *) echo "not a full path: $hook" ;; esac
```

A role file of `build` keeps the jobs this runner takes today. Restrict access with a [runner group limited to trusted workflow refs](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/manage-access) if the plan allows it.

Use absolute paths to the runner's `rustup` and `cargo` directories for `RUSTUP_HOME` and `CARGO_HOME` in `~/actions-runner-krnl/.env`. Restart the service after editing that file. When the pinned Rust version changes and the runner is idle, list its toolchains with `rustup toolchain list` and uninstall versions that queued releases no longer need with `rustup toolchain uninstall <old-toolchain>`. Set both runner home variables for these commands.

From Rohit's Mac account, start, check or stop the LaunchAgent with the matching command.

```sh
cd ~/actions-runner-krnl
./svc.sh start
./svc.sh status
./svc.sh stop
```

To remove the runner, stop it first and run these commands from the same directory. Check that `krnl-mac` disappears under **Settings → Actions → Runners** before removing the local directory.

```sh
./svc.sh uninstall
./config.sh remove --token "$(gh api -X POST repos/KRNL-Studio/krnl-os/actions/runners/remove-token --jq .token)"
```

### Mac signing runner

The `apple` job signs with the Developer ID. It runs on `krnl-mac` as the same macOS user as the `mac` build, whose npm and Cargo dependencies run their own code. That user owns the runner's own files (`~/actions-runner-krnl`, its `.env`, `.path` and hooks) and the Rust and Node toolchains. A build can leave code behind in any of them that the `apple` job then runs, or a process that outlives its job and uses the signing keychain while `apple` has it unlocked, or reads the notarisation key. Separate jobs do not separate them. `.github/ci/test_workflow_scope.py` lists `apple` as the one signing job that shares a runner with a build, and fails if another joins it. The owner closes the gap with a runner of its own for `apple`:

1. Make a second macOS user for signing alone, a **Standard** user (not an administrator), for example `krnl-sign`, and sign in to it once in the GUI so it has a login keychain. Close its home to other users: `sudo chmod 700 /Users/krnl-sign` (macOS leaves homes readable by everyone, and the runner's credentials will live there). Keep the build user's `sudo` behind a password, so a build cannot reach the other user's files. A disposable macOS VM per release is stronger still, and the same steps apply inside it.
2. Sign in as that user. Install a runner of the same version as `krnl-mac` in `~/actions-runner-sign`, registered with `./config.sh --unattended --url https://github.com/KRNL-Studio/krnl-os --token <token> --name krnl-mac-sign --labels krnl-mac-sign`. Get the token with `gh api -X POST repos/KRNL-Studio/krnl-os/actions/runners/registration-token --jq .token`, which lasts an hour.
3. Give the runner a path with nothing the build user can write: `printf '/usr/bin:/bin:/usr/sbin:/sbin\n' > ~/actions-runner-sign/.path`. The `apple` job calls `security`, `codesign`, `xcrun`, `hdiutil` and `ditto` by name, and `/usr/local/bin` or Homebrew, which the build user owns, would otherwise come first. If the job needs another tool, install it where only an administrator can write.
4. Copy `.github/ci/runner/job-gate.sh` to `~/actions-runner-sign/hooks/job-gate.sh` and write `release` to `~/actions-runner-sign/hooks/krnl-ci-role`. With that file the gate takes only a release tag's push and a manual run on main. Put `ACTIONS_RUNNER_HOOK_JOB_STARTED=/Users/krnl-sign/actions-runner-sign/hooks/job-gate.sh` in `~/actions-runner-sign/.env`, then `./svc.sh install` and `./svc.sh start`. It runs while that user is signed in: after a restart of the Mac, sign in to both users again before a release.
5. Check `krnl-mac-sign` is idle under **Settings → Actions → Runners**.
6. Only then merge a change that moves `apple` to `runs-on: [self-hosted, macOS, ARM64, krnl-mac-sign]`, adds that runner to the Mac rules in `.github/ci/check-runner-cost.py` (a tag or a manual run, with a timeout, and the only Mac runner for `APPLE_*`), and empties `SHARED_SIGNING_RUNNERS` in `.github/ci/test_workflow_scope.py`. Merged earlier, the next release waits for a runner that is not there.

### Check the rehearsal

```sh
gh run list --repo "$source_repo" --workflow krnl-release.yml --event workflow_dispatch --commit "$release_sha"
gh run list --repo "$source_repo" --workflow krnld-release.yml --event workflow_dispatch --commit "$release_sha"
gh run view "$desktop_run" --repo "$source_repo" --json headSha,conclusion,jobs
gh run view "$runner_run" --repo "$source_repo" --json headSha,conclusion,jobs
```

Set `desktop_run` and `runner_run` to the two run IDs and `test_dir` to a fresh test folder. Expect both runs on the frozen SHA. Check the desktop Apple log for two Apple acceptances and both staples, both Mac package checks, all Linux installs and opens, and the Linux fixture update job. Check the runner's four builds, seven unpack-and-run jobs and release-files job. If a required job fails, open it and read its failing step with `gh run view <run-id> --repo "$source_repo" --log-failed`. AppImage tool HTTP 504s are retried in the build. If the repo or inputs change, rehearse the new candidate.

From the frozen source checkout, use Bash with ORAS 1.3.2, Python 3 and OpenSSL. Use a GitHub account with read access to the private staging package and a classic PAT with `read:packages`. Get the `ghcr.io/...@sha256:...` references from the rehearsal's transfer steps. After a partial retry, use the references from the successful producer jobs.

```bash
gh run view "$desktop_run" --repo "$source_repo" --log |
  grep -E -- '-(mac-packages-signed|linux-packages|update-test-mac|update-live-mac) \(ghcr.io/'

restore_staged() {
  local ref=$1 dest=$2 scratch token actor result=0
  local registry=ghcr.io/krnl-studio/krnl-os-release-staging
  [[ "$ref" == "$registry"@sha256:* && ! -e "$dest" ]] || return 2
  actor=$(gh api user --jq .login) || return
  read -rs -p 'GitHub Packages PAT: ' token || return
  printf '\n'
  scratch=$(mktemp -d) || return
  GITHUB_ACTOR="$actor" REGISTRY_TOKEN="$token" GITHUB_REPOSITORY="$source_repo" \
    GITHUB_WORKSPACE="$PWD" RUNNER_TEMP="$scratch" TRANSFER_PATH="$dest" \
    TRANSFER_NAME= TRANSFER_DIGEST="${ref#*@}" \
    bash .github/actions/release-transfer/transfer.sh || result=$?
  rmdir "$scratch"
  return "$result"
}

# Set the three *_ref variables to the corresponding digest references from the log.
restore_staged "$mac_signed_ref" "$test_dir/mac"
restore_staged "$linux_packages_ref" "$test_dir/linux"
restore_staged "$mac_update_ref" "$test_dir/update-test-mac"
```

The transfer script authenticates to GHCR, checks the manifest and the `files.tar` payload against their SHA-256 digests, and extracts the verified files into the requested folder. Run the Mac fixture on a disposable test Mac or VM with a clean login keychain before the first launch of the signed app.

```sh
CI=true UPDATE_TEST_CI_MAC=1 krnl/tools/update-test.sh run "$test_dir/update-test-mac"
```

### Signed Mac checklist

On a disposable test Mac or VM, set `dmg` to the signed image in `$test_dir/mac/dmg` and `test_dir` to a private, empty test folder. Use a fresh login keychain for this user. Open from a writable copy of the signed app so it can restart normally.

```sh
codesign --verify --verbose=2 "$dmg"
xcrun stapler validate "$dmg"
hdiutil attach -readonly -nobrowse -mountpoint "$test_dir/mounted" "$dmg"
app="$test_dir/KRNL OS.app"
ditto "$test_dir/mounted/KRNL OS.app" "$app"
hdiutil detach "$test_dir/mounted"
codesign --verify --deep --strict --verbose=2 "$app"
codesign -dvv "$app" 2>&1 | grep '^Authority=Developer ID Application:'
xcrun stapler validate "$app"
spctl --assess --type execute --verbose=4 "$app"
exe=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")
/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist"
lipo -archs "$app/Contents/MacOS/$exe"
codesign -dvv "$app/Contents/MacOS/krnld" 2>&1 | grep '^Authority=Developer ID Application:'
lipo -archs "$app/Contents/MacOS/krnld"
"$app/Contents/MacOS/krnld" version
open -na "$app" --args --db "$test_dir/krnl.db" --windows 2
```

Expect Developer ID Application, valid staples, Gatekeeper acceptance, version `0.1.0` and `arm64` plus `x86_64`, for the app and for krnld beside it, which says `krnld 0.1.0`. Mark each item with the run ID and Mac/OS used.

Quit the native instance before launching the Intel slice on Apple silicon with Rosetta.

```sh
arch -x86_64 "$app/Contents/MacOS/$exe" --db "$test_dir/krnl-intel.db" --windows 2
```

- [ ] **Mac updater fixture.** Run the fixture command above on a disposable Mac or VM before opening the signed app. Confirm it refuses the replayed, unversioned and wrong-key updates, then installs the valid update and relaunches on the new version. Record the fixture result even if the Actions job is green.
- [ ] **Settings.** In the focused window choose **KRNL OS → Settings…**. Return to the workspace and press **Cmd+comma**. Both open Settings in the focused window.
- [ ] **Title bars.** With two windows open, switch **Settings → Appearance** between Light and Dark. Focus and drag each by its title bar in both modes. Check text contrast, traffic lights, no overlapping controls and independent movement.
- [ ] **GitHub sign-in.** As a workspace owner or admin, open a project's **GitHub** dialog and choose **Sign in to GitHub**. Check that the message gives the verification address and code. Use **Open GitHub**, approve with a test account and confirm the app shows the right account and asks to use it. Choose **Use this account** and check the signed-in message. Keep codes out of screenshots.
- [ ] **MCP approve and discard.** Copy the local **Server URL** from **Account menu → MCP connections**. In a disposable Claude Code project run `claude mcp add --transport http krnl-release-check <server-url>`, then use `/mcp` to start sign-in. The browser waits while the KRNL OS app opens the review. Approve one read-only request and check the client can use a read tool. Start another fresh client connection, choose **Discard this request** in the app and check that it gets no access.
- [ ] **Restore last page.** Open a specific project page, note its title, then quit with **Cmd+Q**. Reopen the same app and database with `open -na "$app" --args --db "$test_dir/krnl.db"`. The window returns to that page.
- [ ] **Mac picker and export.** Attach a uniquely named small text file with known contents to a message in the test workspace. Use the Mac file picker to select it, send the message and open the attachment. As an admin choose **Settings → Export workspace**. Use `unzip -l <export.zip>` and extract the entry to compare its bytes to the picked file. Expect the file and its original contents in the ZIP.

For a failed item, record the step, build SHA, run ID and visible error. Keep the tags off the remote until every checklist item and the package checks pass.

## 4. Retire any stale source tags ahead of the release push

On 8 November 2026, both source tags were pushed for a failed release attempt and pointed to `7ec79d520bf67c2d0ecc8e09ce12bee06f4f38c1`. Check both repositories again. The release owner handles this preparation before the final push.

```sh
git ls-remote --tags origin "refs/tags/$app_tag" "refs/tags/$app_tag^{}" "refs/tags/$runner_tag" "refs/tags/$runner_tag^{}"
git ls-remote --tags "https://github.com/$releases_repo.git" "refs/tags/$app_tag" "refs/tags/$runner_tag"
gh release list --repo "$releases_repo" --limit 100 --json tagName,isDraft
```

If the public repo has either release, draft or tag, inspect it before proceeding. A version people could already have installed must get a new version, since the updaters only move forwards. If the public repo is clear and the source refs are the known failed attempt, record their tag object and target IDs, then retire only the stale source refs. A protected ref must be handled by the repository owner under its existing rules.

```sh
git push --atomic origin ":refs/tags/$app_tag" ":refs/tags/$runner_tag"
for tag in "$app_tag" "$runner_tag"; do
  if git show-ref --verify --quiet "refs/tags/$tag"; then git tag -d "$tag"; fi
done
git ls-remote --tags origin "refs/tags/$app_tag" "refs/tags/$runner_tag"
```

Expect no matches from the final command. With one stale remote ref, delete only that ref. If either ref differs from the failed attempt or has a downstream user, stop and resolve that history first. Keep an ordinary non-force push for the actual release.

## 5. Push the two tags together

Fetch main once more. If it moved, stop and revalidate the new SHA. Wait for any other publish jobs to finish before starting this pair.

```sh
(
  set -e
  git fetch --no-tags origin main
  test "$(git rev-parse FETCH_HEAD)" = "$release_sha"
  git tag -a "$app_tag" "$release_sha" -m "KRNL OS $version"
  git tag -a "$runner_tag" "$release_sha" -m "krnld $version"
  git push --atomic origin "refs/tags/$app_tag" "refs/tags/$runner_tag"
  gh run list --repo "$source_repo" --event push --commit "$release_sha" --limit 20
)
```

Expect two new runs at that SHA. Each checks the token, builds, checks and signs its packages, then publishes. The two publish jobs queue so they can safely update the same public branch. The desktop live update jobs run after publication. If the push is rejected, read back both refs and check the ruleset and the SHA before retrying. If a run fails, inspect the failed job, the public releases and the feeds before deciding what to retry. Resolve any leftover draft with the release owner. After a publish job partly succeeded, retry the failed jobs with the original artifacts and tag. Published asset bytes are immutable to the publisher. If a rebuild is needed after public exposure, use a new version.

## 6. Check what clients see

```sh
feed_base="https://raw.githubusercontent.com/$releases_repo/refs/heads/main/updates"
gh release view "$app_tag" --repo "$releases_repo" --json url,isDraft,assets
gh release view "$runner_tag" --repo "$releases_repo" --json url,isDraft,assets
gh api "repos/$releases_repo/releases/latest" --jq .tag_name
for feed in app krnld; do
  curl -fsSL "$feed_base/$feed.json" |
    jq -e --arg v "$version" '.version == $v and (.platforms | length > 0)'
  curl -fsSL "$feed_base/$feed.json" | jq -r '.platforms[].url' | sort -u |
    while IFS= read -r url; do curl -fsIL "$url" > /dev/null || exit 1; done
done
```

Expect `app-v0.1.0` as latest, two public releases and both feeds at `0.1.0`. Expect the Mac DMG and app archive, the Linux packages, the four krnld archives, their update signatures and the respective manifest. The live AppImage job must update its fixture from `0.0.1` and relaunch on `0.1.0`. Prepare a disposable runner with an older test binary that pins the production feed and key, since this is the first public release. Use `krnld update --check` to see the offer and `krnld update` while idle to exercise verification and installation. Confirm `krnld version` says `krnld 0.1.0`. The hosted Node kit does not install the Rust runner; its separate smoke check is in step 2.

On a disposable Mac or VM with a clean login keychain, load the `restore_staged` function above from the frozen source checkout. Set `mac_live_ref` to the rehearsal's `update-live-mac` digest. The rehearsal uses the same commit as the tag and keeps this fixture available after the tag run cleans up its own bundles.

```bash
restore_staged "$mac_live_ref" "$test_dir/update-live-mac" &&
  CI=true UPDATE_TEST_CI_MAC=1 krnl/tools/update-test.sh live "$test_dir/update-live-mac" "$version"
```

The desktop tag run deletes its staging versions after publication and the live Linux update check succeed. The krnld tag run deletes them after publication succeeds. The source repository needs admin access under **Manage Actions access** on the staging package for its workflow token to delete versions. Failed tag runs keep their files for diagnosis or retry. After finishing the Mac live check and any diagnosis, clean each rehearsal or abandoned run by ID. Use an account with package admin access and a classic PAT with `read:packages` and `delete:packages` supplied through `GH_TOKEN`.

```sh
bash .github/actions/release-transfer/cleanup.sh "$source_repo" "$run_id"
```

If a feed or asset still serves an older version, allow the publisher's ten-minute readback to finish. Check its log before retrying. If an already-offered artifact fails the live update or the signed app checks, withdraw the affected release.

## Withdraw an offered release

1. In the source repo's **Actions**, cancel any queued or running publish for the affected tag. Stop reruns while withdrawing it. Record the release tag, failing run and current feed contents. Identify the bad manifest (`app.json` or `krnld.json`) and the public branch commit `Offer <tag> to installed clients`. Review it with `git show <offer-sha>` in a clean checkout of the releases repository.
2. Revert that feed commit on the public repo's `main` with `git revert --no-edit <offer-sha>`. This restores the previous manifest, or removes the file if this was the first offer. Check `git show --stat HEAD`, then push with `git push origin HEAD:main`, or open and merge the revert via the repo's normal protected-branch path. If a newer safe offer is already live, leave it in place. If the old `updates` release exists, check the matching manifest and any `.prev` asset. Remove any that point to the bad release using `gh release delete-asset updates <name> --repo "$releases_repo" --yes`. Keep a verified previous legacy offer where one exists.
3. Withdraw the GitHub release so direct and cached feed links stop resolving. Use `gh release edit <bad-tag> --repo "$releases_repo" --draft --latest=false`. If GitHub refuses to draft an already published release, preserve the incident evidence and have the owner use **Releases → bad release → Delete**. Retain the tags for audit. When there is a previous safe desktop release, mark it latest with `gh release edit <safe-app-tag> --repo "$releases_repo" --latest`. If the CDN still serves a bad asset, recheck after its cache expires.
4. Verify the public raw feed returns the previous version or 404, the bad asset URLs no longer download without authentication and **Releases → Latest** shows only a safe desktop release if one exists. Take the same checks from another network. An installed bad version will stay installed. Publish a higher signed version to move it forward, and review database compatibility before any manual reinstall. To undo a separate hosted kit deploy, use [Go live's kit recovery guidance](go-live.md#agent-kit-updates).
