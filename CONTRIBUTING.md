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

KRNL OS is under the Functional Source License 1.1, ALv2 Future License (see
[LICENSE](LICENSE)). The connectors and the dev mode SDK are under the MIT License.
By submitting a contribution, you agree that it is released under the licence of
the part of the repo it changes.
