# The workstation's Linux runners

The self-hosted Linux runners are QEMU guests on one workstation. `ci-runner.py` runs them under systemd
user units: `krnl-ci.target` starts `krnl-ci-vm@<guest>.service` for each guest in `GUESTS`.

| Guest | Image | Labels | Takes | Build cache |
|---|---|---|---|---|
| `2204`, `2404`, `2604` | Ubuntu 22.04, 24.04, 26.04 | `krnl-<release>`, `krnl-linux` | what `job-gate.sh` admits: pushes, schedules, manual runs, the repository's own pull requests | yes, except for a release tag's build and any manual run on main |
| `release` | Ubuntu 24.04 | `krnl-release` | only a push of an `app-v*` or `krnld-v*` tag and a manual run on main | none |

Each guest runs one job on a fresh overlay of its image, then powers off, and its service starts the next.
Before a guest boots, the host asks GitHub for a runner registration that works for that one job (a
just-in-time runner configuration) and puts it in the guest's seed. GitHub removes the runner when its job
ends. The host removes it itself when the guest stops without a job, and removes any it left offline the
next time that guest starts. A job can find its own guest's registration (it runs with sudo), but no
registration a job could copy is any use after that job. Two guests are admitted to a job at once
(`broker()`), the release guest included. The release guest shares the 24.04 image, so changing that image
(`refresh 2404`, `bake 2404`) waits until both `krnl-ci-vm@2404` and `krnl-ci-vm@release` are stopped.

Every step on the host that could fail (the overlay, `/dev/kvm`, `xorriso`, `job-gate.sh`) comes before the
registration, so a guest that cannot start does not register a runner on each restart. A guest whose boot
script fails switches itself off, and its service starts it again with a new registration.

## The host's GitHub token

Registering and removing runners needs a token on the host, outside every guest, in
`~/.config/krnl-ci/github-token`, mode 600. Make it as the owner: **GitHub → Settings → Developer settings →
Fine-grained tokens → Generate new token**, resource owner **KRNL-Studio**, **Only select repositories:
krnl-os**, repository permission **Administration: Read and write** (GitHub adds Metadata: Read). That is
the permission GitHub requires for a repository's runners, and it is broad: keep the token on the host only,
record its expiry in VaultOS and renew it before then. Without a readable token, or with one GitHub refuses,
no guest starts and the journal says why.

## Installing this version on the host

Do this as the workstation's own user, from a checkout of the commit to install.

1. Under **Settings → Actions → Runners**, wait until no Linux runner is busy.
2. Save the token: `install -d -m 700 ~/.config/krnl-ci`, then `(umask 077; cat > ~/.config/krnl-ci/github-token)`,
   paste it and press Ctrl-D.
3. Stop the runners and keep the code that runs now, in place of any older copy:

   ```sh
   python3 ~/krnl-build/ci/bin/ci-runner.py stop
   test -e ~/krnl-build/ci/bin.pre-jit || cp -a ~/krnl-build/ci/bin ~/krnl-build/ci/bin.pre-jit
   rm -rf ~/krnl-build/ci/bin.previous && cp -a ~/krnl-build/ci/bin ~/krnl-build/ci/bin.previous
   units=$(dirname "$(systemctl --user show -P FragmentPath krnl-ci.target)")
   echo "$units"
   cp "$units/krnl-ci.target" ~/krnl-build/ci/krnl-ci.target.previous
   ```

   `bin.previous` is the code that ran until now, and `bin.pre-jit` the last code that registered runners
   the old way, kept from the first install of this version on. `echo` prints the folder of the user
   units, such as `/home/<user>/.config/systemd/user`. If it prints `.`, or `cp` fails, systemd does not
   know `krnl-ci.target`: stop and find where it was installed.
4. Install the new code and the target, which now starts the release guest too:

   ```sh
   units=$(dirname "$(systemctl --user show -P FragmentPath krnl-ci.target)")
   test -f "$units/krnl-ci.target" || echo "krnl-ci.target not found: stop here"
   install -m 755 .github/ci/runner/ci-runner.py .github/ci/runner/job-gate.sh ~/krnl-build/ci/bin/
   install -m 644 .github/ci/runner/krnl-ci.target "$units/krnl-ci.target"
   systemctl --user daemon-reload
   python3 ~/krnl-build/ci/bin/ci-runner.py check-token
   python3 ~/krnl-build/ci/bin/ci-runner.py start
   ```

   `check-token` lists the repository's runners, registers one with a label no workflow names, removes it,
   and ends with "The token can list, register and remove KRNL-Studio/krnl-os's runners." A token that can
   only read stops here with "can list runners but not register one".
5. Watch the guests start with `journalctl --user -f -u 'krnl-ci-vm@*'`. Each of the four says
   `krnl-<guest>: registered krnl-<guest>-<time>-<hex> (runner <id>) for one job` and names its serial
   console log in `~/krnl-build/ci/logs`, where the runner says `Listening for Jobs`. Under **Settings →
   Actions → Runners**, four new runners are idle: `krnl-2204-…`, `krnl-2404-…`, `krnl-2604-…` and
   `krnl-release-…`. The old `krnl-2204-rog`, `krnl-2404-rog` and `krnl-2604-rog` are offline.
   - `no GitHub token at …`, or `… must belong to this user and be readable by no one else`: step 2.
   - `GitHub answered 403 …`, with `Administration: Read and write`: the token lacks the permission, or
     the organization has not approved it yet.
   - `GitHub's rate limit was reached`: the guests wait and try again. It passes within the hour.
   - `/dev/kvm is not available`, `xorriso is not installed` or `job-gate.sh is missing`: fix the host; no
     runner is registered meanwhile.
   - `krnl-ci: the runner could not start` in a serial console log: the guest's boot script failed and the
     guest switched itself off. Its service registers a new runner and tries again; the lines before it
     say what failed.
   - After `GitHub answered 401` or `403`, a guest waits five minutes before its service tries again.
   - `could not register a runner after 5 tries`: GitHub could not be reached. The service starts again
     after 12 seconds and keeps trying. Nothing is left registered.
6. Check a job runs: re-run a short job on a build guest, for example the latest pull request run's
   `release files (test)` (krnld release, krnl-2404), with `gh run rerun <run-id> --job <job-id> --repo
   KRNL-Studio/krnl-os`. It passes, the journal shows the 2404 guest power off and register again, and the
   runner it used is gone from the list. The release guest is only proven by the next release tag: its
   `releases token` job is the first to run there.
7. Once jobs run, remove the old registrations, and any `krnl-token-check-…` runner a stopped
   `check-token` left: **Settings → Actions → Runners → krnl-2204-rog → Remove
   runner**, and the same for `krnl-2404-rog` and `krnl-2604-rog`. Then `rm ~/krnl-build/ci/vol/state/krnl-*.tar`
   (start the volume with `systemctl --user start krnl-ci-volume.service` if it is stopped). Their
   credentials are dead once the runners are removed.

## Rolling back

1. `python3 ~/krnl-build/ci/bin/ci-runner.py stop`. Stopping removes each guest's registration, unless
   GitHub cannot be reached at that moment (step 4 covers that).
2. Put the old code back. `bin.previous` is the code that ran before the last install; to go back to
   registering runners the old way from a later version of this code, use `bin.pre-jit` in its place.

   ```sh
   rm -rf ~/krnl-build/ci/bin && mv ~/krnl-build/ci/bin.previous ~/krnl-build/ci/bin
   units=$(dirname "$(systemctl --user show -P FragmentPath krnl-ci.target)")
   cp ~/krnl-build/ci/krnl-ci.target.previous "$units/krnl-ci.target"
   systemctl --user daemon-reload
   ```

3. If `krnl-2204-rog`, `krnl-2404-rog` and `krnl-2604-rog` are still listed under **Settings → Actions →
   Runners**, the old registrations still work: `python3 ~/krnl-build/ci/bin/ci-runner.py start`. If they
   are gone (removed in step 7, or by GitHub after 14 days offline), register again first:
   `systemctl --user start krnl-ci-volume.service && rm -f ~/krnl-build/ci/vol/state/krnl-*.tar`, then
   `gh api -X POST repos/KRNL-Studio/krnl-os/actions/runners/registration-token --jq .token | python3 ~/krnl-build/ci/bin/ci-runner.py register`,
   then `start`.
4. Remove any runner named `krnl-<guest>-<digits>-<hex>` still listed under **Settings → Actions → Runners**.
5. The old code has no release guest, so jobs on `krnl-release` wait. Push no release tag until the new
   code is back, or the workflows' `releases-token`, `sign` and `publish` jobs are moved back.

## What only the workstation shows

The tests in `.github/ci/test_ci_runner.py` and `test_job_gate.py` use a fake GitHub and a fake QEMU. Only a
real guest shows that the runner takes its registration from `ACTIONS_RUNNER_INPUT_JITCONFIG`, connects
and takes a job; that GitHub accepts the registration with self-update turned off; that GitHub removes
the runner after its job; that `drop-cache.sh` unmounts the cache in a real guest; and that the release
guest boots from the 24.04 image beside the 24.04 build guest.

The runner code (actions/runner 2.338.2, `JobHookProvider.cs`) gives the job-started hook a fresh
environment: the runner's own `GITHUB_*` and `RUNNER_*` values, not the job's or the workflow's `env:`. The
gate relies on that. Check it again when `RUNNER_VERSION` changes.
