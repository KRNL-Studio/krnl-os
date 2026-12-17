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
| `hub/src/` | The React UI, served by both backends | Yes |
| `hub/server/`, `hub/convex/` | The legacy TypeScript backend behind os.krnl.studio until the Fly.io cutover | **No.** Only the fixes needed to keep production running. It will be deleted |
| `legacy/` | The retired desktop app and sharing service | No |

A behaviour change to an API the UI calls goes in `krnl/` first. While both backends exist,
`krnl/tools/side-by-side` compares them. Entries in its `gate/known.json` only get removed,
and adding one needs the coordinator's OK.

## Tests are part of the change

- A bug fix comes with a test that fails without it. New behaviour comes with tests for it.
  Nobody writes them later.
- Before a PR, run the checks for what you touched:
  - `krnl/`: `cargo fmt --check`, then
    `cargo clippy --workspace --exclude krnl-desktop --all-targets --locked -- -D warnings`, then
    `cargo test --workspace --exclude krnl-desktop --locked`.
  - `packages/connectors/`: `npm run check`.
  - `hub/`: see `hub/AGENTS.md` (`npm run lint`, `npm test`, `npm run build`).
- If a user can see or touch the change, check it in a real browser with the `verify`
  skill (`.claude/skills/verify/`) and keep its screenshots.
- Don't make a test pass by sleeping, widening a timeout or reading the wall clock twice.
  Pin the time or wait on the condition instead.

## Git and CI

- Work on a branch and open a PR. Never push to `main`, never force-push a branch someone
  else is using, and never commit `handoff/`.
- Pull request and scheduled CI runs on GitHub's standard hosted runners, free for a public
  repository: `runs-on: ubuntu-24.04` (4 vCPU, 16 GB) in `hub-ci.yml`, `krnl-ci.yml`,
  `krnl-smoke.yml`, `repo-policy.yml` and `side-by-side.yml`, and `macos-15` and `windows-2025` for
  the Mac and Windows jobs, which run on every pull request and push to `main` they cover. Boat is
  no longer used for CI.
- The Linux and Mac release jobs, the cloud image build and the desktop smoke's keychain job stay on the
  self-hosted runners (`[self-hosted, linux, x64, krnl-2204|2404|2604]` and `krnl-mac`), which cost
  nothing.
- On 17 December 2026 Rohit approved `windows-2025` for `windows` and `open-windows` in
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
- `.github/ci/check-runner-cost.py` holds the runner allowlist. Ask before adding a runner, a
  larger or paid runner size (any hosted label other than the standard ones above), a hosted
  runner in a release workflow, or a schedule.
- Don't delete or restart the parked sync branches (`kob-merge`, `kob-sync-s3`,
  `kob-sync-enroll`, `kob-verify-2`).

## Secrets and data

- Secrets live in VaultOS. Never print, log or commit one, and never paste one into an
  issue, a PR or a test fixture.
- Don't read the production database or production logs without Rohit's OK.

## Writing

Plain British English, short sentences, no em dashes, in code comments, copy, commit messages
and PRs alike. The product is **KRNL OS**. Internal names that still say `atlas` stay as
they are (see `hub/AGENTS.md`).
