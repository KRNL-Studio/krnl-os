# Contributing to KRNL OS

Thanks for helping improve KRNL OS. This guide covers how the code is laid out, how to build it
and what a pull request needs. For a large change, please open an issue first so we can agree on
the behaviour and scope before you spend time on it.

## Where things are

[docs/VISION-AND-ARCHITECTURE.md](docs/VISION-AND-ARCHITECTURE.md) is the plan. Read it before
any change bigger than a fix.

| Path | What it is | Build on it? |
|---|---|---|
| `krnl/` | The Rust core: the server, the API, the encrypted store, the runner and the desktop app | Yes. New backend work goes here |
| `hub/src/` | The React UI, served by both backends | Yes |
| `packages/connectors/` | The connectors helper (MIT) | Yes |
| `packages/devmode/` | The dev mode SDK (MIT) | Yes |
| `hub/server/`, `hub/convex/` | The older TypeScript backend, being retired | No. Only fixes that keep it running |
| `legacy/` | The retired desktop app and sharing service | No |

A change to an API the UI calls goes in `krnl/` first. `krnl/tools/side-by-side` compares the two
backends while both exist.

## What you need

- **Rust**: the version in `krnl/rust-toolchain.toml`. With rustup it is picked up on its own.
- **Node.js 22**, or 22.13 or newer for the connectors.
- **Docker**, for the disposable Postgres the `hub/` tests use.
- On Linux, the desktop app's system libraries:

  ```sh
  sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libxdo-dev libdbus-1-dev pkg-config
  ```

## Build and run

The desktop app serves the UI from `hub/dist-desktop`, so build that first:

```sh
(cd hub && npm ci && npm run build:desktop)
cd krnl
cargo build -p krnld
mkdir -p /tmp/krnl-dev && cargo run -p krnl-desktop -- --db /tmp/krnl-dev/krnl.db
```

`--db` keeps your test data apart from the home you use every day. [krnl/README.md](krnl/README.md)
covers the server, the runner and the other crates.

For the tests in `hub/`, start a disposable Postgres:

```sh
docker run -d --name atlas-test-pg -p 54329:5432 -e POSTGRES_PASSWORD=postgres postgres:17-alpine
```

## Checks

Run the checks for each part you changed.

**`krnl/`**

```sh
cargo fmt --check
cargo clippy --workspace --exclude krnl-desktop --all-targets --locked -- -D warnings
cargo test --workspace --exclude krnl-desktop --locked
```

**`hub/`** (see also [hub/AGENTS.md](hub/AGENTS.md))

```sh
npm run lint
npm test
npm run build
```

**`packages/connectors/`** or **`packages/devmode/`**

```sh
npm ci && npm run check
```

## Tests come with the change

- A bug fix comes with a test that fails without it.
- New behaviour comes with tests for it.
- Don't make a test pass by sleeping, widening a timeout or reading the clock twice. Pin the time
  or wait on the condition instead.
- If people can see or touch the change, try it in the app and add screenshots to the pull request.

## Writing

Use plain British English and short sentences, in code comments, copy, commit messages and pull
requests alike. Don't use em dashes. The product is **KRNL OS**. Some internal names still say
`atlas` (packages, tables, the test database). Leave them as they are, but don't add new ones.

`docs/agent-api.md` is generated from the code, so change the code, not the file.

## Secrets

Keep API keys, tokens, passwords and database credentials out of commits, issues, pull requests
and test fixtures. To report a security problem, see [SECURITY.md](SECURITY.md) and don't open a
public issue.

## Pull requests

Work on a branch and open a pull request against `main`. Keep it to one change, and say in the
description what it changes for people and how you checked it.

<!-- LAUNCH: PR 537 replaces the licence paragraph at the end of this file with the PolyForm
Noncommercial licence and the contributor licence agreement (CLA.md). Keep the next paragraph and
everything below it as they are until that is decided, so 537 still merges cleanly. -->

Include a short description of the change, how you checked its behavior, and
screenshots for visible UI changes. Add focused tests for new backend behavior
and bug fixes. PRs should target `main`.

## CI for pull requests from forks

Our full CI runs on our own machines, and a pull request from a fork never runs
there. A fork's pull request gets a smaller set of checks on GitHub's runners
(`.github/workflows/fork-pr.yml`): lint, type checks and builds, but not the test
suites. Once a maintainer has read the change, they push it to a branch in this
repository and open a pull request from that branch, which runs the full CI.

## Licence and contributor licence agreement

KRNL OS is source available under the PolyForm Noncommercial License 1.0.0 (see
[LICENSE](LICENSE)). The connectors (`packages/connectors/`) and the dev mode SDK
(`packages/devmode/`) are under the MIT License.

KRNL OS is also sold under commercial licences, so we need the right to include
your work in those. Before we can merge your first pull request, you need to
sign the [contributor licence agreement](CLA.md) (CLA). You keep the copyright in
your work; the CLA gives us a licence to use it.

To sign, read [CLA.md](CLA.md), then post this comment on your pull request,
exactly as written:

```text
I have read the KRNL OS Contributor Licence Agreement and I sign it.
```

The CLA check records your GitHub account, the time and the pull request, and
passes. You sign once: later pull requests from the same account pass straight
away. Every person with a commit in the pull request needs to sign, so commit with
an email address that is linked to your GitHub account. If you contribute for
your employer, make sure they agree first (see section 5 of the CLA). If the check
seems stuck, comment `recheck`.
