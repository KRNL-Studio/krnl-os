# KRNL OS: rules for coding agents

These apply across the repo. `hub/AGENTS.md` adds the hub's own rules. Where the two
differ, the more specific one wins.

## Where things are going

`docs/VISION-AND-ARCHITECTURE.md` is the plan. Read it before any change bigger than a fix.

| Path | What it is | Build on it? |
|---|---|---|
| `krnl/` | The Rust core: `krnl-serve`, `krnl-api`, the store, the desktop app | Yes. New backend work goes here |
| `packages/connectors/` | The connectors sidecar (MIT) | Yes |
| `packages/devmode/` | Dev mode verifier | Yes |
| `hub/src/`, `hub/shared/` | The React UI and its typed API contract | Yes |

The UI calls the Rust core. Keep the RPC names, kinds, arguments, results and row types in
`hub/shared/api.ts` in step with changes in `krnl/`. The core checks the names and kinds.
Each public handler also needs an isolation fixture for the workspace and guest checks.
Use integration tests against the local core for the payloads.

## Tests are part of the change

- A bug fix comes with a test that fails without it. New behaviour comes with tests for it.
  Nobody writes them later.
- Before a PR, run the checks for what you touched:
  - `krnl/`: `cargo fmt --check`, then
    `cargo clippy --workspace --exclude krnl-desktop --all-targets --locked -- -D warnings`, then
    `cargo test --workspace --exclude krnl-desktop --locked`.
  - `packages/connectors/`: `npm run check`.
  - `hub/`: see `hub/AGENTS.md` (`npm run lint`, `npm test`, `npm run build`).
- Other agents build on the same computer. Start a cargo build, clippy or test through the shared queue:
  `node krnl/tools/heavy.mjs cargo test -p krnl-store`. The hub's `npm test`, `npm run lint` and
  `npm run build:test-core` already do. It waits for a place, so let it wait: don't make a lock of your own.
- If a user can see or touch the change, check it in a real browser with the `verify`
  skill (`.claude/skills/verify/`) and keep its screenshots.
- Don't make a test pass by sleeping, widening a timeout or reading the wall clock twice.
  Pin the time or wait on the condition instead.

## Git and CI

- Work on a branch and open a PR. Never push to `main`, never force-push a branch someone
  else is using, and never commit `handoff/`.
- Hub CI, repo policy, core CI and the desktop smoke use standard hosted runners for
  pull requests. Linux uses `ubuntu-24.04`. The Mac check (`krnl-mac.yml`) uses `macos-15`,
  but only on `main` and by hand: a pull request does not wait for a Mac. For a change to the desktop app,
  build it and run `krnl/tools/smoke.mjs` on a Mac before you merge. GitHub often has no Mac free, so the
  check asks again by itself, five times in all.
  Core CI also uses `windows-2025`. CLA and uptime use `ubuntu-latest`.
- The cloud image check and the PR checks for the desktop updater and Windows signing use
  `ubuntu-24.04`. The Linux and Mac releases, cloud core publish, the server image and desktop smoke's keychain job run
  on our own runners (`krnl-2204`, `krnl-2404`, `krnl-2604` and `krnl-mac`).
  Their slow Linux builds run on `krnl-build`: one-job containers on a faster machine, which
  `.github/ci/build-runner/start.sh` must start before each release. The owner approved it on
  25 December 2026.
- On 17 December 2026 the owner approved `windows-2025` for `windows` and `open-windows` in
  `krnl-release.yml`, free while the repository is public.
- A pull request from a fork must never reach a self-hosted runner. Every self-hosted job that a
  pull request can start carries
  `if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository`
  (or a condition the policy can show is false for a fork), and `check-runner-cost.py` fails
  without it. Since a fork's pull request runs its own copy of the workflows, the runners also
  refuse one themselves (`.github/ci/runner/job-gate.sh`), and the repository requires approval
  from all external contributors before a fork's workflows run (Settings → Actions). Read what a
  fork changes under `.github/` before approving its run. A fork's pull request runs the hosted jobs
  with no secrets and a read-only token. Only `cla.yml` may use `pull_request_target` or
  `issue_comment`, and it must never check out the pull request's code.
- Every job has `timeout-minutes`, 120 at most. Without it a hung step runs for six hours on GitHub's
  runners and for days on ours.
- `.github/ci/check-runner-cost.py` holds the runner allowlist. Ask before adding a runner, a
  larger or paid runner size (any hosted label other than the standard ones above), a hosted
  runner in a release workflow, or a schedule.
- Every worktree keeps up to 26 GB of build output in `krnl/target`. Delete your own when your pull request
  is merged. `python3 krnl/tools/clean-builds.py` lists what no build has touched for two days, and
  deletes it with `--delete`.
- Don't delete or restart the parked sync branches (`kob-merge`, `kob-sync-s3`,
  `kob-sync-enroll`, `kob-verify-2`).

## Secrets and data

- Secrets live in VaultOS. Never print, log or commit one, and never paste one into an
  issue, a PR or a test fixture.
- Don't read the production database or production logs without the owner's OK.

## Writing

Plain British English, short sentences, no em dashes, in code comments, copy, commit messages
and PRs alike. The product is **KRNL OS**. Internal names that still say `atlas` stay as
they are (see `hub/AGENTS.md`).
