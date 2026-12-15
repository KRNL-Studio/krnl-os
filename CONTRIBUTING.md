# Contributing to KRNL OS

Thanks for helping improve KRNL OS. Please open an issue before a large change so
we can agree on the behavior and scope.

## Local setup

KRNL OS's current web app is in `hub/`. The `legacy/` directory contains the
retired desktop app and sharing service.

1. Install Node.js 22 or newer.
2. Run `cd hub && npm ci`.
3. Copy `.env.local.example` to `.env.local` and fill it in: your own Postgres
   (set up with `supabase/atlas-provision.sql`, then `npm run db:migrate`) and
   your own WorkOS environment.
4. Run `npm run dev` to start the web app and its API.

For the tests, start a disposable Postgres:
`docker run -d --name atlas-test-pg -p 54329:5432 -e POSTGRES_PASSWORD=postgres postgres:17-alpine`.

Keep API keys and database credentials out of commits.

## Before opening a pull request

Run these checks from `hub/`:

```sh
npm run typecheck
npm test
npm run build
```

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
