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

Expect a clean checkout, two prints of `0.1.0` and green required checks for that SHA. Releases always build with KRNL OS's own OAuth App and ignore any `KRNL_GITHUB_APP_CLIENT_ID` variable ([GitHub](github.md)). In **Actions**, check Core CI, Desktop smoke and Mac check on the chosen SHA. If one has yet to pass on that SHA, use **Run workflow → main** on it and confirm the run SHA. Check Hub CI and the owner's release gates for the same candidate. If a required job was skipped or the SHA moved, stop and establish a green candidate.

GitHub often has no Mac free. Mac check then asks again by itself, five times in all. If it still has no result, run the same steps on your own Mac, in a clean checkout of that SHA. They take about 20 minutes. The app opens a window for a moment, with a profile of its own.

```sh
(cd hub && npm ci && npm run build:desktop)
cd krnl
node tools/heavy.mjs cargo build -p krnl-desktop --features smoke --locked
node tools/smoke.mjs --bin target/debug/krnl-desktop
node tools/heavy.mjs cargo build --workspace --locked
node tools/heavy.mjs cargo test --workspace --exclude krnl-desktop --locked --no-fail-fast
```

## 2. Check credentials by name and the hosted site

In the source repository's **Settings → Secrets and variables → Actions → Secrets**, add `KRNL_RELEASES_TOKEN` just before release. Use an owner-provisioned fine-grained token with **Contents: Read and write** for the public releases repository. Record its expiry. The workflows check write access by creating and deleting a draft. The source repo's automatic token has access to the source repo.

```sh
gh secret list --repo "$source_repo"
gh variable list --repo "$source_repo" --json name --jq '.[].name'
curl -fsSL https://os.krnl.studio/api/health | jq -e '.ok and .database == "ok" and (.commit | length == 40)'
curl -fsSL https://os.krnl.studio/api/health | jq -r .commit
node hub/scripts/smoke.mjs https://os.krnl.studio --kit
node --input-type=module -e 'import { manifestFor } from "./hub/scripts/kit-sign.mjs"; console.log(manifestFor("hub/public/agent").version)'
curl -fsSL https://os.krnl.studio/agent/kit.json | jq -r .version
```

Expect the token name, `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_TEAM_ID`, `APPLE_API_KEY`, `APPLE_API_ISSUER`, `APPLE_API_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. With Windows switched on, also expect the repository variable `KRNL_WINDOWS_RELEASE`, and in the environment `windows-signing` the secrets `WINDOWS_CERTIFICATE`, `WINDOWS_PKCS11_KEY` and `WINDOWS_PKCS11_PIN` and the variable `WINDOWS_PKCS11_MODULE` ([Windows](#windows)). Restore or renew any missing or expired item in the owner console. Check that **Enable Device Flow** is still ticked in KRNL OS's OAuth App settings. Keep these build inputs fixed from rehearsal through publication.

The health commit must match the chosen hosted deployment. The kit signature and all file hashes must pass. Compare the two kit versions when deploying the same checkout. The kit version is a content hash and the web version is a Git commit. The GitHub releases and their manifests carry the desktop and krnld version. If the web rollout needs a new deploy, deploy the signed production image on Fly.io as described in [Go live](go-live.md), then repeat the checks. If the hosted kit stays on an earlier deploy by design, record its SHA and kit hash.

## 3. Rehearse the signed candidate

Open **Actions → Desktop release → Run workflow → main** and **Actions → krnld release → Run workflow → main**. These branch runs build and check the packages. The desktop Mac signing job should sign and notarise when its credentials are present. The krnld one signs and notarises only from `main` or a tag, and needs them all. Publication and release-key signing run on the tag push.

### Linux build runners

The slow Linux builds wait for the `krnl-build` label, which no machine has until you start it. Do this just before a rehearsal, and again just before pushing the tags:

```sh
.github/ci/build-runner/start.sh          # five runners: three for the app, two for krnld
.github/ci/build-runner/start.sh --stop   # once the Linux builds have passed
```

They run side by side on the Instabox `krnl-builds` (16 cores). On 25 December 2026 the app's three took 10 minutes there, against 53 one after another on the ROG. If the Instabox is not available, name any Linux machine you reach by SSH that has Docker and a `/data` folder with 20 GB free: `--host HOST`. Each runner takes one job, then its container is deleted. No GitHub token goes to the machine. The signing and publishing jobs stay on `krnl-2404`.

### Mac runner

The Mac jobs use the repository runner `krnl-mac` for release tags and manual rehearsals. Keep the Mac awake and the owner logged in while the jobs run. Intel builds use the x86-64 Rust target and checks run under Rosetta. Signing uses a temporary keychain. The runner checks the DMG and both slices of the app. It skips launches and updater tests because installed apps use the login keychain. Run those checks on a disposable Mac or VM.

A workflow in any branch of this repository can target this runner. Only people with write access can push a branch here, and a pull request from a fork never reaches the runner: the release jobs skip one, and the runner refuses one itself through `.github/ci/runner/job-gate.sh`, which `ACTIONS_RUNNER_HOOK_JOB_STARTED` in `~/actions-runner-krnl/.env` must name. A refusal ends the job before any of its steps runs, `if: always()` ones included, by stopping the runner's `Runner.Worker` process. The runner then waits for its next job. Restrict access with a [runner group limited to trusted workflow refs](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/manage-access) if the plan allows it.

Use absolute paths to the runner's `rustup` and `cargo` directories for `RUSTUP_HOME` and `CARGO_HOME` in `~/actions-runner-krnl/.env`. Restart the service after editing that file. When the pinned Rust version changes and the runner is idle, list its toolchains with `rustup toolchain list` and uninstall versions that queued releases no longer need with `rustup toolchain uninstall <old-toolchain>`. Set both runner home variables for these commands.

From the owner's Mac account, start, check or stop the LaunchAgent with the matching command.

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

### Windows

Keep Windows off for v0.1.0. Only the exact lower-case value `true` for `KRNL_WINDOWS_RELEASE` enables it. Capital letters or extra spaces leave it off. With Windows off, the desktop release builds only Linux and Mac packages.

Before each release, check both the repository variable and the organisation variables available to this repository. An unset repository variable can inherit an organisation variable of the same name. The workflow cannot tell where the value came from.

When enabled, a rehearsal or an `app-v*` tag builds the NSIS installer `krnl-os_x64-setup.exe`. The release key signs the update. The updater reads the `windows-x86_64` entry in `app.json`.

An update asks first, then closes every KRNL OS window for that Windows user, including other open profiles. It installs the new version and requests a restart. The installer refuses to install an older version over a newer one.

Signing and publishing for Linux and Mac wait for the Windows jobs to finish. A queued Windows job can delay the release. A failed Windows job leaves the run red but does not prevent Linux and Mac signing or publication. Failures in the shared signing or publishing steps still stop the release.

If a Windows job fails, publication warns and omits the installer. Installed Windows apps keep their current version. The stable link `releases/latest/download/krnl-os_x64-setup.exe` stops working until a release includes Windows again. Fix the problem and tag a new version. A retry cannot replace a published release.

GitHub's `windows-2025` runner compiles the app. A `krnl-2404` runner packs and signs it without running the app. A second Windows job checks the signatures, installs the app, keeps it open for 20 seconds, reinstalls and uninstalls it. That job opens the app itself, so it cannot prove automatic restart. Pull requests test Windows signing and layout on Linux with throwaway keys.

#### Before Windows is ever switched on

- Check runner availability. The owner approved the two hosted jobs in [AGENTS.md](../AGENTS.md). Windows releases remain off until the owner enables them.
- Restrict the `windows-signing` environment to `main` and `app-v*` tags.
- Put the certificate, HSM, PKCS#11 module, credentials and time-stamping service in place.
- Reserve the first opt-in for a signed rehearsal on `main`. Require it to pass before tagging.
- Arrange a real Windows install, upgrade, automatic restart and uninstall. Test two versions and confirm that the newer one starts without a manual launch.

#### Set up and rehearse Windows

Signing uses osslsigncode 2.16, built from its source release by `krnl/tools/osslsigncode-install.sh`, which checks the source's SHA-256 first. Ubuntu 24.04's own osslsigncode (2.8) crashes in the PKCS#11 engine when the certificate does not match the key. To move to a newer osslsigncode, change the version and the SHA-256 in that script together, and check the SHA-256 against the release's signed `SHA256SUMS.txt`.

1. Buy an OV or EV code signing certificate in KRNL Studio's name from a CA such as DigiCert, Sectigo or SSL.com. CAs only issue these on a hardware key, either a USB token or a cloud HSM. The workflow reaches the key through a PKCS#11 module.

   krnl-2404 jobs run in a disposable virtual machine made fresh for each job from the runner's image (`.github/ci/runner/`). The module must be inside that machine, and whatever unlocks the key must reach it only through the job's secrets, never be stored in the image, because pull request jobs run on the same runners.
   - **Cloud HSM** (no hardware to keep plugged in), for example a Google Cloud KMS key at HSM protection level, with the CA issuing the certificate against that key's attestation. Bake Google's PKCS#11 library (`libkmsp11`) into the krnl-2404 image (`bake-guest.sh`). Its configuration and the service account's credentials have to come from secrets at signing time; the signing step does not write those yet, so add that step when the HSM is chosen.
   - **USB token**: the disposable machines cannot see a token plugged into the host. It needs a runner of its own with the token passed through, which is a new runner and needs the owner's OK under AGENTS.md.

   Azure Trusted Signing and other services that sign through their own tool, not PKCS#11, would need a different signing step.
2. Create the environment `windows-signing` (**Settings → Environments**). Under **Deployment branches and tags**, allow only `main` and tags matching `app-v*`, so no other branch's run can reach the key. Add these environment **secrets**:
   - `WINDOWS_CERTIFICATE`: the signing certificate first, then its chain up to and including the CA's root, as PEM. Each program is checked against this chain.
   - `WINDOWS_PKCS11_KEY`: the key's PKCS#11 URI, such as `pkcs11:token=krnl;object=signing;type=private`.
   - `WINDOWS_PKCS11_PIN`: the key's PIN or password. Leave it empty if the key has none.
3. Add these environment **variables**:
   - `WINDOWS_PKCS11_MODULE`: the module's full path inside the krnl-2404 machines.
   - `WINDOWS_TIMESTAMP_URL` (optional): the CA's RFC 3161 time-stamping address. Unset uses DigiCert's. Its root must be in Ubuntu's CA certificates, as DigiCert's is.
4. Set the repository variable `KRNL_WINDOWS_RELEASE` to `true` and run a rehearsal (**Run workflow → main**). Check:
   - **sign and pack (windows)** reports every program signed and time-stamped: the installer, `krnl-desktop.exe`, `uninstall.exe` and five NSIS plugins.
   - **open (windows)** passes: the signatures, the install, 20 seconds open, the install over the open app, and the uninstall.
   - **windows (result)** passes, so the installer would be in a release.

   A tag with Windows on and no certificate fails its Windows jobs and publishes without Windows. A rehearsal without the certificate makes an unsigned installer and says so. Rehearse from `main`: a run from another branch cannot enter `windows-signing`, so with Windows on its Windows jobs fail.
5. Once a rehearsal passes, try its installer on a real Windows 10 or 11 PC before the first tag with Windows in it. Fetch it with `restore_staged` ([Check the rehearsal](#check-the-rehearsal); its log line ends `-windows-packages (ghcr.io/...)`). On the PC:
   - Run the installer. Windows must name KRNL Studio as the publisher, and KRNL OS must open.
   - With KRNL OS open, run the installer as the updater does, in PowerShell: `& '.\KRNL OS_<version>_x64-setup.exe' /P /UPDATE /R`. It must close KRNL OS, install, and open it again.
   - Uninstall it in **Settings → Apps**. No `KRNL OS` folder may be left under `%LOCALAPPDATA%`, and no entry in the list. The data in `%APPDATA%\studio.krnl.os` is kept.

   Before tagging, install an older signed rehearsal build and run the newer installer with `/P /UPDATE /R`. Check that the old process exits and the new version starts without a manual launch.

   The app reads the live release channel. Once two Windows releases exist, install the older one on a real PC and accept the update. Check that the app downloads and verifies the update, then restarts on the newer version without help. CI does not cover this end-to-end check.

To check the key works before spending a run, sign any Windows program inside a krnl-2404 machine with the same values, as the job does:

```sh
krnl/tools/osslsigncode-install.sh "$HOME/osslsigncode" && export PATH="$HOME/osslsigncode/bin:$PATH"
WINDOWS_PKCS11_MODULE=/path/to/module.so WINDOWS_PKCS11_KEY='pkcs11:...' \
  WINDOWS_CERTIFICATE_FILE=chain.pem WINDOWS_PKCS11_PIN_FILE=pin.txt \
  krnl/tools/windows-sign.sh some-program.exe
```

Never commit or paste the PIN or a key file. The PIN file is only for this check: delete it afterwards.

### Check the rehearsal

```sh
gh run list --repo "$source_repo" --workflow krnl-release.yml --event workflow_dispatch --commit "$release_sha"
gh run list --repo "$source_repo" --workflow krnld-release.yml --event workflow_dispatch --commit "$release_sha"
gh run view "$desktop_run" --repo "$source_repo" --json headSha,conclusion,jobs
gh run view "$runner_run" --repo "$source_repo" --json headSha,conclusion,jobs
```

Set `desktop_run` and `runner_run` to the two run IDs and `test_dir` to a fresh test folder. Expect both runs on the frozen SHA. Check the desktop Apple log for two Apple acceptances and both staples, both Mac package checks, all Linux installs and opens, and the Linux fixture update job. Check the runner's four builds, its Mac signing job with one Apple acceptance, five unpack-and-run jobs (the two on the Mac also check the signature and the link to the app) and release-files job. If a required job fails, open it and read its failing step with `gh run view <run-id> --repo "$source_repo" --log-failed`. AppImage tool HTTP 504s are retried in the build. If the repo or inputs change, rehearse the new candidate.

From the frozen source checkout, use Bash with ORAS 1.3.2, Python 3 and OpenSSL. Use a GitHub account with read access to the private staging package and a classic PAT with `read:packages`. Get the `ghcr.io/...@sha256:...` references from the rehearsal's transfer steps. After a partial retry, use the references from the successful producer jobs.

```bash
gh run view "$desktop_run" --repo "$source_repo" --log |
  grep -E -- '-(mac-packages-signed|linux-packages|update-test-mac|update-live-mac|windows-packages) \(ghcr.io/'

restore_staged() {
  local ref=$1 dest=$2 scratch token actor result=0
  local registry=ghcr.io/krnl-studio/krnl-os-staging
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

# Set the *_ref variables to the corresponding digest references from the log.
restore_staged "$mac_signed_ref" "$test_dir/mac"
restore_staged "$linux_packages_ref" "$test_dir/linux"
restore_staged "$mac_update_ref" "$test_dir/update-test-mac"
if [[ -n ${windows_packages_ref:-} ]]; then
  restore_staged "$windows_packages_ref" "$test_dir/windows"
fi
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

Start the Linux build runners first ([Linux build runners](#linux-build-runners)).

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

Expect two new runs at that SHA. Each checks the token, builds, checks and signs its packages, then publishes. The two publish jobs queue so they can safely update the same public branch. The desktop live update jobs run after publication. The desktop run then builds and publishes the server image, which takes about half an hour, so the run stays open after the app is out. If the push is rejected, read back both refs and check the ruleset and the SHA before retrying. If a run fails, inspect the failed job, the public releases and the feeds before deciding what to retry. Resolve any leftover draft with the release owner. After a publish job partly succeeded, retry the failed jobs with the original artifacts and tag. Published asset bytes are immutable to the publisher. If a rebuild is needed after public exposure, use a new version.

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
