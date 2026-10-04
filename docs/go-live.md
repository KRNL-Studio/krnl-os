# Running atlas.krnl.studio

Atlas moved from Convex to Supabase Postgres on 5 October 2026, after the Convex
deployment was disabled for going over the free plan. This is how it runs now.

## Where everything is

| Part | Where |
| --- | --- |
| Site and API | Vercel project `atlas` (team `rohit-krnl`), deployed from `hub/` by the CLI; functions in `bom1` (Mumbai) |
| Database | Supabase project **KRNL OS** (Mumbai, `jrlkifrwgcabqyfnwwvf`), schema `atlas`, role `atlas_app` (owns `atlas`, nothing else) |
| Live updates | Supabase Realtime in the same project; `atlas_private.announce` sends the change notices |
| Sign-in | WorkOS AuthKit, client `client_01M3P7ZS712SZF53RQCWRNZYFH`. The environment was provisioned through Convex; move it to a WorkOS account you own before closing the Convex account |
| Secrets | Vault OS → **Atlas**: `ATLAS_DATABASE_URL`, `ATLAS_TOPIC_SECRET`, `CRON_SECRET`, `WORKOS_*`; the same values are set on Vercel |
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

## If something breaks

- **Function errors**: Vercel → atlas → Logs (or `vercel logs atlas.krnl.studio`).
- **Live updates stop** but saving works: check that `select atlas_private.announce('{"tables":[]}'::jsonb, 'probe')`
  raises no warning as `atlas_app` (`npm run db:migrate` prints this check).
- **Restore from the Convex export** into an empty schema:
  `ATLAS_DATABASE_URL=... npx tsx scripts/import-convex.ts <unzipped export> --skip-history`.
- One-time database setup (role, schema, the announce function) is in
  `hub/supabase/atlas-provision.sql`.
