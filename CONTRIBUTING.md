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

KRNL Studio also sells commercial licences, so we need the right to include your
work in those. Before we can merge your first pull request, you need to agree to
the terms below. Say so in the pull request ("I agree to the contributor licence
agreement in CONTRIBUTING.md"), or sign through the CLA bot when it asks.

### Contributor licence agreement

"We" and "us" are KRNL Studio. "You" are the person, or the organisation on whose
behalf you act, who submits a contribution. A "contribution" is any code,
documentation or other material you submit to us for KRNL OS, in a pull request,
an issue, a patch or otherwise.

1. **You keep your copyright.** This agreement does not transfer ownership of your
   contribution. You can still use it however you like.
2. **Copyright licence.** You grant us, and those who receive software from us, a
   perpetual, worldwide, non-exclusive, free of charge, irrevocable licence to
   use, copy, change, publicly display and perform, sublicense and distribute
   your contribution and works based on it.
3. **Relicensing.** This licence includes the right to license your contribution,
   alone or as part of KRNL OS, under any terms we choose, including the
   PolyForm Noncommercial License, other source-available or open-source
   licences, and paid commercial or proprietary licences.
4. **Patent licence.** You grant us, and those who receive software from us, a
   perpetual, worldwide, non-exclusive, free of charge, irrevocable patent licence
   to make, use, sell, offer for sale, import and otherwise transfer your
   contribution, for the patent claims you can license that your contribution,
   alone or combined with KRNL OS, would infringe.
5. **You can make this grant.** The contribution is your own original work, or you
   have the right to submit it under these terms. If your employer or anyone else
   has rights in it, you have their permission, or they have waived those rights.
   If any part of it comes from someone else, you say so in the pull request,
   with its licence.
6. **No obligation.** We do not have to use your contribution. You give it as is,
   without warranty, and you do not have to support it.
7. **Your name.** We may name you as a contributor, for example in the git history
   and release notes.

These terms cover every contribution you submit to KRNL OS, now and later.
