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
- Pull request CI runs on Boat (boat.dev) VMs, `runs-on: boat` (Ubuntu 24.04, 4 vCPU, 8 GB), in
  `hub-ci.yml`, `krnl-ci.yml`, `krnl-smoke.yml`, `repo-policy.yml` and `side-by-side.yml`. Boat is
  a paid third-party runner, billed per VM second to the owner's Boat plan or wallet. Rohit
  approved it on 5 December 2026, when the self-hosted queue passed 60 runs.
- The release workflows and the desktop smoke's keychain job stay on the self-hosted runners
  (`[self-hosted, linux, x64, krnl-2204|2404|2604]`), which cost nothing.
- A pull request from a fork must never reach Boat or a self-hosted runner. Every job on either
  that a pull request can start carries
  `if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository`
  (or a condition the policy can show is false for a fork), and `check-runner-cost.py` fails
  without it. A fork's pull request runs its own copy of the workflows and could drop that guard,
  so the self-hosted runners also refuse one themselves (`.github/ci/runner/job-gate.sh`), and the
  repository requires a maintainer's approval before a fork's workflows run. Boat has no gate of
  its own, so never approve a fork's run that changes anything under `.github/`. A fork's pull request
  gets `fork-pr.yml` on GitHub's runners instead. Only `cla.yml` may use
  `pull_request_target` or `issue_comment`, and it must never check out the pull request's code.
- `.github/ci/check-runner-cost.py` holds the runner allowlist. Ask before adding a runner, a
  larger Boat size (`boat-large` and up), Boat in another workflow, dispatching a Mac or
  Windows workflow, or adding the `mac windows` or `mac smoke` labels. Those runners bill by
  the minute.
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
