# What running KRNL OS needs

KRNL OS runs at os.krnl.studio. This page lists everything a copy of it needs, so nobody has to find
out from a failed deploy. It is written for Vercel and Supabase, which is how os.krnl.studio runs.
Other hosts have not been tried: see [On another host](#on-another-host).

This page is about the legacy TypeScript backend. To run `krnl-serve`, the core the desktop app and
KRNL Cloud use, on your own server, see [vps.md](vps.md), or [vps-setup.md](vps-setup.md) to do it
with one command.

How os.krnl.studio itself is set up (its projects, keys and runbooks) is in [go-live.md](go-live.md).

## The parts

| Part | What it is | Needed? |
|---|---|---|
| Web app | The React app in `hub/src`, built by `npm run build` into static files | Yes |
| The `/api` server | `hub/server` and the functions in `hub/convex`, bundled by `npm run build` into one Vercel function (`hub/api/handler.js`). `hub/vercel.json` sends `/api/*` to it | Yes |
| Postgres | Everything is stored in one schema, `atlas`, as a role that owns that schema and nothing else. `hub/supabase/atlas-provision.sql` makes the role and schema once; `npm run db:migrate` makes the tables and indexes, and `npm run deploy` runs it before each deploy | Yes |
| Supabase Realtime | Live updates, on private channels in the same Supabase project as the database. `atlas-provision.sql` adds the function and policies it uses | Yes. Without it, a browser refreshes only when a tab comes back after more than 30 seconds hidden, or when the network returns, and agents poll |
| WorkOS | Sign-in: Google, GitHub and a one-time email code, on KRNL OS's own sign-in page. Add `<your address>/api/auth/callback` to the WorkOS redirects | Yes |
| A five-minute cron | Calls `/api/jobs` with `CRON_SECRET`, which runs the scheduled functions that are due. `hub/vercel.json` sets it up on Vercel | Yes |
| File storage | Cloudflare R2 when the `R2_*` variables are set. Otherwise uploaded files stay in Postgres | One of the two |
| what changed? | The changelog service projects link releases to (changes.krnl.studio) | Linking is optional, but the deploy check and `/api/health?deep=1` always ask changes.krnl.studio, and fail if it does not answer. No setting turns that off |
| A GitHub App | Linking repositories to projects ([github.md](github.md)) | Optional |
| Cloudflare Turnstile | A bot check on public forms | Optional |

## Variables

The deploy checks its configuration before it changes anything (`hub/server/configCheck.ts`). A running
server checks its own at `/api/health?deep=1`. Both name each problem in one line. They never print a secret;
a what changed? address that is wrong or does not answer is named.
Production is any deploy where `VERCEL_ENV`, which Vercel sets, is neither `preview` nor `development`.

### Needed everywhere

| Variable | What it is for |
|---|---|
| `ATLAS_DATABASE_URL` | The database connection, as the role that owns schema `atlas`: `postgresql://…` |
| `ATLAS_TOPIC_SECRET` | Signing the names of live-update channels |
| `CRON_SECRET` | Letting the cron and the deep health check in |
| `WORKOS_CLIENT_ID` | Sign-in, and checking its tokens. Sign-in uses the first client, which must be in the same WorkOS environment as `WORKOS_API_KEY`. More, comma separated, are only accepted for tokens, while people move from an old client |
| `WORKOS_API_KEY` | Sign-in |
| `SUPABASE_URL` | Live updates |
| `SUPABASE_PUBLISHABLE_KEY` | Live updates |
| `VITE_SUPABASE_URL` | Live updates in the browser (built into the web app) |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Live updates in the browser (built into the web app) |
| `ATLAS_REALTIME_JWT_SECRET` | Signing passes for live updates: the Supabase project's legacy JWT secret |

### Needed on production

| Variable | What it is for |
|---|---|
| `ATLAS_PUBLIC_URL` | The https origin KRNL OS is served at, with no path, such as `https://os.krnl.studio`. Previews need it too for the remote MCP server, and off Vercel file links point at localhost without it |
| `WHAT_CHANGED_ENCRYPTION_KEY` | Keeping what changed? credentials safe: 32 bytes in base64 (`openssl rand -base64 32`) |
| `ATLAS_DEVMODE_KEYS` | The keys dev mode signs passes with ([devmode.md](devmode.md#the-pass)). Without one, dev mode cannot sign anyone in |

### Optional

| Variable | What it does |
|---|---|
| `WHAT_CHANGED_ORIGINS` | More what changed? addresses a project may link to, comma separated. changes.krnl.studio is built in, and the check makes sure each one answers |
| `WHAT_CHANGED_ORIGIN`, `WHAT_CHANGED_SECRET` | Together, they let KRNL OS sign people in to what changed? and turn on Enable releases. Set both or neither. The secret is at least 32 bytes (`openssl rand -hex 32`) |
| `WHATS_TRUE_ORIGIN`, `WHATS_TRUE_SECRET` | Together, they let KRNL OS sign people in to what's true?, turn on Enable docs and take its stale events ([whats-true.md](whats-true.md)). Set both or neither. The secret is at least 32 bytes (`openssl rand -hex 32`), and must differ from `WHAT_CHANGED_SECRET` |
| `WHATS_TRUE_ORIGINS` | More what's true? addresses a project may link to, comma separated. true.krnl.studio is built in. Nothing about what's true? is checked until one of these four is set |
| `WHATS_TRUE_ENCRYPTION_KEY` | Keeping what's true? tokens safe: 32 bytes in base64 (`openssl rand -base64 32`). Needed on production once any `WHATS_TRUE_` variable is set |
| `R2_BUCKET`, `R2_ACCOUNT_ID` or `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | File storage in R2. Set all of them or none: with only some, the server refuses to start |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_WEBHOOK_SECRET` | The GitHub App. Without them, GitHub shows as not configured |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | A Turnstile check on every public form. Set both or neither: with one, forms take no answers |
| `ATLAS_WORKSPACE_CAP` | Workspaces one account may create (3) |
| `ATLAS_STORAGE_CEILING_BYTES` | Bytes all workspaces together may store (50 GiB) |
| `ATLAS_ERRORS_WORKSPACE` | The id of the workspace whose owners get the daily digest of errors that name no workspace, such as every server error. Without it they are only in the `clientErrors` table |
| `ATLAS_RPC_LIMIT` | Calls to `/api/rpc` a minute (1,200), per signed-in account or, signed out, per network address. Each call in a batch counts. It does not cover agents or MCP |

### Only where you deploy from

| Variable | What it is for |
|---|---|
| `ATLAS_KIT_SIGNING_KEY` | Signing the agent kit (`npm run deploy` refuses to start without it): an Ed25519 private key, base64 PKCS8 DER. Devices update only to a kit signed with it. It never goes on the server |

A copy needs its own key pair. The signing script refuses a key whose public half is not the one the kit pins,
so before the first deploy put your public key (base64 SPKI DER) in place of os.krnl.studio's in four places:
`KIT_PUBLIC_KEY` in `hub/public/agent/atlas-kit.mjs`, and `PINNED_KEY` in `setup.sh`, `setup.ps1` and
`update.sh` in the same folder.

## On another host

Nothing in the code needs Vercel, but `hub/vercel.json` holds what a host has to do for KRNL OS:

- send `/api/*` and the `/.well-known` addresses to the `/api` server, and every other path that is not
  a file to `index.html`;
- send a missing file under `/assets` or `/devmode/v` to the server, which answers 404, rather than to
  `index.html`;
- set the security headers (from `hub/shared/securityHeaders.ts`) and the cache headers;
- call `/api/jobs` every five minutes with `Authorization: Bearer <CRON_SECRET>`.

The `/api` server is a function from a `Request` to a `Response` (`handle` in `hub/server/handler.ts`), bundled
for Node 22. Running it elsewhere has not been tried. The local development server (`hub/server/vite.ts`) shows
what a host has to pass it:

- `remoteAddress`, the caller's network address. Off Vercel, forwarded headers are ignored, so behind a proxy the
  host must pass the real client address, or every caller shares one rate limit;
- `waitUntil`, to keep work going after the response is sent, on a host that stops a function once it answers.

Live updates need Supabase Realtime in the same Supabase project as the database: the server announces
each change through `atlas_private.announce_private`, which `atlas-provision.sql` creates.
