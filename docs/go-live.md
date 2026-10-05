# Running atlas.krnl.studio

Atlas moved from Convex to Supabase Postgres on 5 October 2026, after the Convex
deployment was disabled for going over the free plan. This is how it runs now.

## Where everything is

| Part | Where |
| --- | --- |
| Site and API | Vercel project `atlas` (team `rohit-krnl`), deployed from `hub/` by the CLI; functions in `bom1` (Mumbai) |
| Database | Supabase project **KRNL OS** (Mumbai, `jrlkifrwgcabqyfnwwvf`), schema `atlas`, role `atlas_app` (owns `atlas`, nothing else) |
| Live updates | Supabase Realtime in the same project; `atlas_private.announce` sends the change notices |
| Sign-in | WorkOS AuthKit, **Production** environment of the team Convex created (now signed in with rohit2401a@gmail.com), client `client_01M37P9W1S4GXW1J31BNCCMJ36`. See [Sign-in](#sign-in) |
| Secrets | Vault OS → **Atlas**: `ATLAS_DATABASE_URL`, `ATLAS_TOPIC_SECRET`, `CRON_SECRET`, `WORKOS_*`, `GOOGLE_OAUTH_CLIENT_*`, `GITHUB_OAUTH_CLIENT_*`; the first four are also set on Vercel |
| The Convex export | `/mnt/rog-data/Media/atlas-migration/` on the ROG (with files: `convex-prod-export-files.zip`) |

Session history was not carried over; it starts fresh. Everything else was imported with its
original IDs (`hub/scripts/import-convex.ts`), so links and device keys kept working.

## Deploy

From `hub/`, with `.vercel/project.json` linked (`vercel link --project atlas --scope rohit-krnl`):

```sh
vault inject Atlas .env.deploy --keys ATLAS_DATABASE_URL --format shell
. ./.env.deploy && rm .env.deploy
npm run deploy        # db:migrate (tables and indexes), then vercel deploy --prod
```

`npm run db:migrate` is idempotent. Skip it (deploy with `npx vercel deploy --prod`) when
`convex/schema.ts` did not change.

## Vercel environment

Production and Preview: `ATLAS_DATABASE_URL`, `ATLAS_TOPIC_SECRET`, `CRON_SECRET`,
`WORKOS_CLIENT_ID`, `VITE_WORKOS_CLIENT_ID`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`,
`VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`. Production also has
`ATLAS_PUBLIC_URL=https://atlas.krnl.studio`. A cron calls `/api/jobs` every five minutes to run any
scheduled function that is due.

## Sign-in

Atlas signs in through its own WorkOS **Production** environment (moved from the staging
environment Convex provisioned, `client_01M3P7ZS712SZF53RQCWRNZYFH`, on 5 October 2026).

- **Methods**: Google, GitHub and a one-time email code. No passwords, no SSO.
- **Google**: OAuth client "Atlas sign-in (WorkOS)" in Google Cloud project **Atlas**
  (`articulate-ego-510622-g7`, owned by team@krnl.studio), published to production.
- **GitHub**: OAuth app **Atlas** on rohit3a (client `Ov23liIMlIhTCPhoBCH3`).
- **Access token**: a JWT template adds `email` and `email_verified`.
- **Sessions**: 365 days, refreshed every 5 minutes, ended after 2 days idle. There is no
  custom AuthKit domain, so the browser keeps its refresh token in localStorage (`devMode`).

Everyone's first sign-in after the move re-links their existing account by email (see
`users.ensure`): only when the token says the email is verified, and only for an account
last used with the former environment. The old sign-in stays in `previousTokenIdentifier`.
`WORKOS_CLIENT_ID` on Vercel lists both clients, new first, so tokens from either verify while
people move over. Once everyone has signed in again, drop the old client from it.

To rotate a provider secret: add a new one at Google or GitHub, store it with
`vault add Atlas GOOGLE_OAUTH_CLIENT_SECRET` (or `GITHUB_...`), paste it into WorkOS →
Production → Authentication → Providers, then delete the old one at the provider.

## Check it

```sh
node scripts/smoke.mjs https://atlas.krnl.studio
```

It checks the app shell, deep links, the board engine, the agent files, `/api/health` and
`/api/config`. By hand: sign in, open a chat and send a message, change an issue's status,
type in a doc, and mention an agent to start a run on a connected device.

## Devices

A device paired before the move points at the old Convex address. Once, on that machine:

```sh
curl -fsSL https://atlas.krnl.studio/agent/update.sh | sh
```

It downloads the current kit, repoints `~/.atlas/agent.json` and restarts the runner and
history watcher. The device keeps its key. The ROG was moved on 5 October.

Only orchestrator sessions should keep `atlas-watch.mjs` running under Monitor:

```sh
node ~/.atlas/atlas-watch.mjs --agent "<atlas name>" --project "<project>" --role orchestrator
```

It wakes on mentions, replies in threads the agent has joined, and unaddressed questions
for the orchestrator. Other messages wait for the next `atlas_messages` call. `--all` restores
every other author's post. Add `--digest 15m` (or `1h`) for a compact board digest;
addressed messages still wake immediately unless `--digest-only` is set.
Other agents finish and stop: a person's @mention summons a fresh run through the device's
runner. Check in on each run; `atlas_checkin {full: true}` opts into complete inbox text,
issues, other agents and usage guidance.

## If something breaks

- **Function errors**: Vercel → atlas → Logs (or `vercel logs atlas.krnl.studio`).
- **Live updates stop** but saving works: check that `select atlas_private.announce('{"tables":[]}'::jsonb, 'probe')`
  raises no warning as `atlas_app` (`npm run db:migrate` prints this check).
- **Restore from the Convex export** into an empty schema:
  `ATLAS_DATABASE_URL=... npx tsx scripts/import-convex.ts <unzipped export> --skip-history`.
- One-time database setup (role, schema, the announce function) is in
  `hub/supabase/atlas-provision.sql`.
