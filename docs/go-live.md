# Running os.krnl.studio

KRNL OS moved from Convex to Supabase Postgres on 5 October 2026, after the Convex
deployment was disabled for going over the free plan. This is how it runs now.

Names in angle brackets stand for the real account and project identifiers. Each one is kept in
Vault OS (project Atlas) or shown in the provider's own dashboard:

| Placeholder | What it is | Where the real value is |
| --- | --- | --- |
| `<vercel-project>`, `<vercel-team>` | The Vercel project that serves os.krnl.studio, and its team | Vercel dashboard, or Vault OS → Atlas |
| `<marketing-vercel-project>` | The Vercel project that serves app.krnl.studio | Vercel dashboard |
| `<supabase-project-ref>` | The Supabase project's reference id | Supabase dashboard (Project Settings), or the host in `ATLAS_DATABASE_URL` |
| `<workos-client-id>`, `<former-workos-client-id>` | The WorkOS client of the Production environment, and the staging one it replaced | WorkOS dashboard, or `WORKOS_CLIENT_ID` in Vault OS → Atlas |
| `<google-cloud-project-id>` | The Google Cloud project that holds the Google sign-in client | Google Cloud console |

## Where everything is

| Part | Where |
| --- | --- |
| Site and API | Vercel project `<vercel-project>` (team `<vercel-team>`), deployed from `hub/` by the CLI; functions in `bom1` (Mumbai) |
| Database | Supabase project **KRNL OS** (Mumbai, `<supabase-project-ref>`), schema `atlas`, role `atlas_app` (owns `atlas`, nothing else) |
| Live updates | Supabase Realtime in the same project, on private channels: `atlas_private.announce_private` sends the change notices, and the `atlas_listen` / `atlas_presence` policies on `realtime.messages` admit listeners with a pass from `/api/realtime-token` |
| Sign-in | Our own page on WorkOS, **Production** environment of the team Convex created (now signed in with the owner's own account), client `<workos-client-id>`. See [Sign-in](#sign-in) |
| Secrets | Vault OS → **Atlas**: `ATLAS_DATABASE_URL`, `ATLAS_TOPIC_SECRET`, `CRON_SECRET`, `WORKOS_*`, `GOOGLE_OAUTH_CLIENT_*`, `GITHUB_OAUTH_CLIENT_*`, `ATLAS_KIT_SIGNING_KEY`; the first four are also set on Vercel (the kit signing key never is) |
| Files | Cloudflare R2 bucket (`R2_BUCKET`), with metadata in Postgres. See [File storage](#file-storage-cloudflare-r2) |
| Watching | GitHub Actions: `uptime.yml` (manual-only until a schedule is turned on) and `backup.yml` (nightly dump to R2, monthly restore check). Errors the app reports are rows in `clientErrors`. See [Watching it](#watching-it) and [Backups](#backups) |

Session history was not carried over; it starts fresh. Everything else was imported with its
original IDs (`hub/scripts/import-convex.ts`), so links and device keys kept working.

## Domains

`os.krnl.studio` is the address (Vercel project `<vercel-project>`; `www.os.krnl.studio` redirects to it). The
old `atlas.krnl.studio` stays on the same project so nothing that knows it breaks: pages redirect to
`os.krnl.studio` (`hub/vercel.json`), while `/api`, `/agent`, `/connect`, `/callback` and
`/.well-known` are served there directly. Devices paired before the move keep calling it; a
redirect would drop their `Authorization` header. The KRNL marketing app that used `os.krnl.studio`
before now lives at `app.krnl.studio` (Vercel project `<marketing-vercel-project>`).

## Deploy

From `hub/`, with `.vercel/project.json` linked (`vercel link --project <vercel-project> --scope <vercel-team>`):

```sh
vault inject Atlas .env.deploy --format shell
. ./.env.deploy && rm .env.deploy
npm run deploy        # check the config, sign the agent kit, db:migrate (tables and indexes), vercel deploy --prod, check the live config
```

`npm run deploy` first checks that production is configured (`server/configCheck.ts`), on the
variables in your shell, and stops before changing anything if it is not. That is why the vault
project Atlas must hold every variable listed under [Vercel environment](#vercel-environment),
not just the database address and the kit key. It names each problem in one line:

- a required variable is missing, or one that must be an address or a 32-byte key is not;
- `ATLAS_DEVMODE_KEYS` gives an empty key set, so dev mode could not sign anyone in (the Dev mode
  page says "Signing is not configured on this server" when a running site is in this state);
- a what changed? origin does not answer. `https://changes.krnl.studio` is built in and always
  checked, with any in `WHAT_CHANGED_ORIGINS`.

Vercel's copy of a variable can differ from the vault's, so after deploying the script asks the
running site, which checks its own variables at `/api/health?deep=1` (it needs the cron secret, and
answers 503 with the problems in `config`). The same by hand:

```sh
curl -s -H "Authorization: Bearer $CRON_SECRET" 'https://os.krnl.studio/api/health?deep=1'
```

`npm run deploy` also stamps the commit it deploys into `hub/.build-commit` (with `-dirty` added when
the working tree has uncommitted changes), because the CLI upload carries no `.git` and Vercel only
sets `VERCEL_GIT_COMMIT_SHA` for deployments made from Git. `/api/health` reports it, so the live
version can always be read: `curl -s https://os.krnl.studio/api/health` gives
`{"ok":true,"database":"ok","ms":14,"commit":"<sha>"}`. The commit is `null` for a build that had
neither the variable nor the stamp nor a checkout to ask (a bare `vercel deploy`).

`npm run deploy` refuses to start without `ATLAS_KIT_SIGNING_KEY`: it signs the agent kit
(`scripts/kit-sign.mjs` writes `public/agent/kit.json` and `kit.sig`, which are not committed),
and devices update themselves only to a signed kit. `npm run db:migrate` is idempotent; without
`ATLAS_DATABASE_URL` the deploy skips it, which is fine when `convex/schema.ts` did not change.
Always deploy through `npm run deploy`: a bare `npx vercel deploy --prod` would ship the kit
without a fresh signature, and devices would refuse it until the next signed deploy.

After deploying, the script checks the kit as devices do. Just after promotion the edge can serve
the old `kit.json` beside the new `kit.sig` for a few seconds, so it tries again for about 90
seconds before it calls the kit wrong (KOB-121). It then asks the running site how it is
configured, whatever the kit check said, and fails if either is wrong.

## Vercel environment

Production and Preview: `ATLAS_DATABASE_URL`, `ATLAS_TOPIC_SECRET`, `CRON_SECRET`,
`WORKOS_CLIENT_ID`, `WORKOS_API_KEY`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`,
`VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `ATLAS_REALTIME_JWT_SECRET`. Production also has
`ATLAS_PUBLIC_URL=https://os.krnl.studio`, `ATLAS_DEVMODE_KEYS` (dev mode passes, [devmode.md](devmode.md#the-pass); Vault OS, project Atlas), `WHAT_CHANGED_ENCRYPTION_KEY` (32 bytes in base64, `openssl rand -base64 32`; it keeps linked what changed? credentials safe), and, once the KRNL OS GitHub App exists, its five
`GITHUB_APP_*` and `GITHUB_WEBHOOK_SECRET` values ([github.md](github.md); until then GitHub shows as
not configured). A cron calls `/api/jobs` every five minutes to run any
scheduled function that is due.

The what changed? service at `https://changes.krnl.studio` is approved by the code, with no
variable. `WHAT_CHANGED_ORIGINS` (comma separated, https origins) only adds more addresses, for a
staging copy say.

### Signing people in to what changed? (KOB-8)

Two more variables turn on `/api/auth/sso/*`, where KRNL OS signs people in to what changed?. They go
together: with either unset every one of those routes answers 404, and the deploy check
(`server/configCheck.ts`) fails when only one is set.

| Variable | Value |
|---|---|
| `WHAT_CHANGED_ORIGIN` | `https://changes.krnl.studio`. One https origin with no path and no slash on the end, and one that `WHAT_CHANGED_ORIGINS` (or the built-in address) approves. Its callback, `<origin>/api/auth/krnl/callback`, is the only address a code is ever sent to. |
| `WHAT_CHANGED_SECRET` | 32 random bytes or more, made with `openssl rand -hex 32`, in Vault OS project Atlas. The same value is `KRNL_OS_SECRET` on what changed?. It signs the ID tokens (HS256) and authenticates what changed?'s server calls, so anyone who holds it can sign in as anyone: a shorter one is refused. Hex has only letters and digits, so HTTP Basic carries it as it is; KRNL OS compares the password as written and does not URL-decode it. |

To rotate it, list both as `new,old` on each side (KRNL OS signs with the first and accepts either),
deploy both apps, then drop the old one. A new table, `ssoCodes`, has an index, so `npm run db:migrate`
must run before the deploy that carries it (`npm run deploy` does).

### Enabling releases from KRNL OS (KOB-8)

The same two variables, `WHAT_CHANGED_ORIGIN` and `WHAT_CHANGED_SECRET`, also turn on **Enable releases** on a
project's Releases page. An owner or admin chooses a changelog address, or an existing product, and KRNL OS makes
or finds the product in what changed? and links it, with no token to paste. Nothing else is set up by hand.

KRNL OS signs a short assertion (HS256, `typ` `krnl-provision+jwt`, 60 seconds) for the person pressing the button
and sends it to `<WHAT_CHANGED_ORIGIN>/api/integration/krnl/provision`. what changed? acts as that person, and only
workspace owners there can enable or revoke. Three more settings matter, and each must be right on its own:

| Setting | Why |
|---|---|
| `ATLAS_PUBLIC_URL` (KRNL OS) | It is the `iss` of every assertion. It must equal `KRNL_OS_ORIGIN` on what changed?, or every call is refused as an invalid assertion. |
| `WORKOS_API_KEY` (KRNL OS) | The person's email and whether WorkOS has verified it are read from WorkOS in the same request, never taken from the browser. An unverified email gets a message and no call. |
| `WHAT_CHANGED_ENCRYPTION_KEY` (KRNL OS) | Seals the token what changed? returns, as for a hand-made link. Enable refuses, before any call, when it is unset. |

On what changed? the matching settings are `KRNL_OS_ORIGIN` (this app's `ATLAS_PUBLIC_URL`), `KRNL_OS_SECRET` (the
same value as `WHAT_CHANGED_SECRET`) and `PUBLIC_ORIGIN`. When `WHAT_CHANGED_ORIGIN` (approved as above),
`WHAT_CHANGED_SECRET`, `ATLAS_PUBLIC_URL`, `WORKOS_API_KEY` or `WORKOS_CLIENT_ID` is unset or unusable, the page
offers only the manual form and the server refuses to enable. The log names the setting, never its value. Secret
rotation is as above: `new,old` on both sides, then drop the old one.

- A person can enable or revoke 30 times in 10 minutes. After that: "Too many attempts".
- what changed?'s own error words are never shown. Each failure has a KRNL OS sentence, and the logs hold only the
  command, the status and the code, never an assertion, a token, an address or an email.
- Unlinking revokes the token in what changed? first and then drops the link. If the revoke fails, the link is still
  dropped and the person is told to revoke the token under Agents in what changed?.
- To move a hand-made link to Enable: open **Manage link**, choose **Use an existing product** (or make a new one).

### what's true? (WST-5)

what's true? (`https://true.krnl.studio`) keeps a project's product docs true ([whats-true.md](whats-true.md)). Four
variables, as for what changed?, and the same rules for each:

| Variable | Value |
|---|---|
| `WHATS_TRUE_ORIGIN` | `https://true.krnl.studio`, approved by default; `WHATS_TRUE_ORIGINS` (comma separated) adds self-hosted ones. |
| `WHATS_TRUE_SECRET` | 32 random bytes or more (`openssl rand -hex 32`), in Vault OS project Atlas. The same value is `KRNL_OS_SECRET` on what's true?. It signs sign-in ID tokens for client `whats-true`, the Enable docs assertion (audience `<WHATS_TRUE_ORIGIN>/api/integration/krnl/provision`), and what's true?'s events. Rotate it as `new,old` on both sides. |
| `WHATS_TRUE_ENCRYPTION_KEY` | 32 bytes in base64 (`openssl rand -base64 32`). Seals each project's product token. |

On what's true? the matching settings are `KRNL_OS_ORIGIN` (this app's `ATLAS_PUBLIC_URL`), `KRNL_OS_SECRET` and
`PUBLIC_ORIGIN`. Enable docs also needs `ATLAS_PUBLIC_URL`, `WORKOS_API_KEY` and `WORKOS_CLIENT_ID`, as Enable releases
does. Two new tables, `whatsTrueLinks` and `whatsTrueEvents`, have indexes, so `npm run db:migrate` runs before the
deploy that carries them (`npm run deploy` does).
  KRNL OS revokes the hand-made token it replaces.
- Deleting a project does not revoke its token yet. Revoke it with **Unlink** first.

### Limits on open sign-up (all optional)

Anyone can sign up, so each of these caps what that costs. Set them in Production (and Preview)
only to change the defaults; a value that is not a whole number is ignored.

| Variable | Default | What it does |
|---|---|---|
| `ATLAS_WORKSPACE_CAP` | `3` | Workspaces one account may create. An account already over it keeps its workspaces; only creating another is refused, with a message that names support@krnl.studio. `0` closes workspace creation. Joining workspaces is never limited. |
| `ATLAS_STORAGE_CEILING_BYTES` | `53687091200` (50 GiB) | Bytes all workspaces together may store. Past it every upload and file copy is refused (507) with "KRNL OS storage is full right now ... Email support@krnl.studio". Each workspace also keeps its own 5 GB limit. The total is read at most every 30 seconds per server instance, never per upload, so the ceiling can be passed by a few uploads, not more. |

Sign-in is limited in code, with no variable (`convex/signInLimits.ts`), because WorkOS alone allows
about a hundred guesses at each six-digit code. Sending a code: three in ten minutes and ten a day to
one address, twenty an hour from one network address. Trying a code: five tries per address in a
quarter of an hour, counted before WorkOS is asked (the sixth is refused even if it is right, until a new code is sent, which starts
with five tries again), and thirty from one network address. A refusal is a 429 with `Retry-After` and
"Try again in N minutes". The count is the same for an address with an account and one without, and
a refused request is not charged to anyone, so one client cannot lock an address's owner out. Shared
networks (an office, a school) share the network allowance.
A new index, `workspaces.by_createdBy`, backs the workspace cap: `npm run deploy` creates it.

### Public forms (Turnstile is optional)

A public form link is limited in code: ten submissions a minute from one network address, a hundred a
minute to one form, and a daily cap on saved responses per form (500 unless its owner sets another number
under Forms, at most 10,000). Hits on the form's hidden bot trap are counted on their own and never spend
those budgets.

To put a Cloudflare Turnstile check on every public form, create a Turnstile widget for `os.krnl.studio`
and set both in Production (and Preview), then redeploy:

| Variable | What it is |
|---|---|
| `TURNSTILE_SITE_KEY` | The widget's site key. It is public: the form page carries it. |
| `TURNSTILE_SECRET_KEY` | The widget's secret key. The server sends it to Cloudflare to check each answer. Store it in Vault OS. |

With neither set, forms behave as before. With both set, the page shows the check, its Content-Security-Policy
lets in `https://challenges.cloudflare.com` for script, frame and connect, and an answer is saved only after
Cloudflare passes the token. If Cloudflare cannot be reached the respondent is told to try again; the check is
never skipped. With only one of the two set, forms take no answers (503) and the server log says why.

## Live updates (Realtime)

Changes are announced on private channels named `atlas-<home>-<hmac>` (`server/engine/runtime.ts`
`topicFor`): `g` everyone signed in, `u<user>` one user, `w<workspace>` a workspace's members,
`p<workspace>` its presence room. Browsers and the agent kit fetch a ten-minute pass from
`POST /api/realtime-token` (a person's sign-in token, or a device's agent key) and renew it
before it runs out, so someone removed from a workspace stops hearing it within ten minutes.

- The pass is an HS256 JWT signed with the project's **legacy JWT secret**
  (`ATLAS_REALTIME_JWT_SECRET`, from Project Settings → JWT Keys → Legacy JWT Secret). The legacy
  secret is a "previously used" key and is still trusted. **Do not revoke it** without first
  importing a KRNL OS signing key and switching `server/realtime.ts` to it: live updates would stop.
- The pass has the `anon` role, not `authenticated`: other apps in KRNL OS grant `authenticated`
  access to their tables, and `anon` is what the public key already gives anyone.
- The policies and `announce_private` are in `hub/supabase/atlas-provision.sql`. Without
  `ATLAS_REALTIME_JWT_SECRET` the endpoint returns no pass: browsers fall back to refreshing on
  focus, and agents poll.

## File storage (Cloudflare R2)

Uploaded files (chat attachments, board images, document media) live in an R2 bucket, and Postgres
keeps their metadata. Without the R2 variables the bytes stay in Postgres (`files` table), which is
what tests and local development use.

Four variables, stored in Vault OS → Atlas and set on Vercel (Production, and Preview if wanted). Set
all four or none: with only some set, the functions refuse to start and the error names the missing
ones, rather than quietly falling back to Postgres.

- `R2_BUCKET`: the bucket name.
- `R2_ACCOUNT_ID`, or `R2_ENDPOINT` (`https://<account id>.r2.cloudflarestorage.com`).
- `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`: an R2 API token with Object Read & Write on that
  bucket only. The region is always `auto`.

What changes once they are set:

- New uploads go to R2. Files already in Postgres are still served from there until migrated.
- Downloads still pass through KRNL OS, which checks the signed-in user's access before streaming the
  object (with `Range` support). The bucket is not public and no presigned links are issued.
- Upload links are single-use and bound to their target, owner and workspace. Each workspace has a
  5 GB limit; an upload past it is refused with 413. All workspaces together are held to
  `ATLAS_STORAGE_CEILING_BYTES` (50 GiB by default; see "Limits on open sign-up").
- The sweep runs in the existing five-minute `/api/jobs` cron (`CRON_SECRET`). It removes uploads
  not attached within 24 hours, and the bytes of files whose metadata was deleted.

Runbook for switching over:

1. Create the bucket and the API token. Store the four values in Vault OS (`vault add Atlas R2_BUCKET`,
   and so on), then add them to Vercel.
2. `npm run deploy` from `hub/`, as usual. From here on new uploads go to R2.
3. Dry run, from `hub/`, with `ATLAS_DATABASE_URL` and the R2 variables loaded as in
   [Deploy](#deploy):

   ```sh
   npm run files:migrate-to-r2 -- --dry-run
   ```

   It prints what it would copy and changes nothing.
4. Copy:

   ```sh
   npm run files:migrate-to-r2
   ```

   Each file is copied, read back, and checked against its recorded size and SHA-256 before it is
   marked as in R2. The run is idempotent and resumable: finished files are skipped, so an
   interrupted run can simply be started again. Exit status 1 means some files were skipped; the log
   names them. Fix the cause and run it again.
5. Verify: `node scripts/smoke.mjs https://os.krnl.studio`, then open an older attachment and an
   older board image. The copy summary should show no problems.
6. Only when step 5 is clean, and after a fresh backup of the Supabase database:

   ```sh
   npm run files:migrate-to-r2 -- --purge-postgres
   ```

   This deletes a Postgres copy only when the R2 object is present with the same size and SHA-256,
   which it reads back first. Any mismatch is kept and reported. Purging is the step that frees
   Postgres space, and KRNL OS cannot undo it.

Once any file has moved to R2, do not unset the variables to roll back: those files cannot be read
without them. Fix forward instead. Both the R2 objects and the Postgres copies exist until the purge.

## Sign-in

KRNL OS signs in through its own WorkOS **Production** environment (moved from the staging
environment Convex provisioned, `<former-workos-client-id>`, on 5 October 2026).

- **Methods**: Google, GitHub and a one-time email code. No passwords, no SSO.
- **Google**: OAuth client "Atlas sign-in (WorkOS)" in Google Cloud project **Atlas**
  (`<google-cloud-project-id>`, owned by team@krnl.studio), published to production.
- **GitHub**: OAuth app **Atlas** on the owner's GitHub account (its client ID is in Vault OS → **Atlas**).
- **Access token**: a JWT template adds `email` and `email_verified`.
- **Sessions**: 365 days, refreshed every 5 minutes, ended after 2 days idle.
- **Our own sign-in page.** People never see a WorkOS page. `/signin` (`src/pages/SignIn.tsx`)
  asks for an email code or links to Google or GitHub, and the server does the rest
  (`server/session.ts`, `/api/auth/*`) with `WORKOS_API_KEY`: key "KRNL OS server (sign-in)",
  stored in Vault as `KRNL_WORKOS_API_KEY`. The refresh token lives in an HttpOnly cookie,
  `krnl_session`, on `/api/auth`; the page keeps only the access token, in memory
  (`src/auth/`). A second, readable cookie, `krnl_signed_in=1`, holds nothing secret: it tells
  `/` to boot the app instead of the landing page, also straight after Google or GitHub. A browser that still has the old AuthKit session in localStorage moves it
  into the cookie on its first visit (`/api/auth/adopt`), so nobody is signed out by the
  switch. Google and GitHub come back to `https://os.krnl.studio/api/auth/callback`, which
  must be listed under WorkOS → Production → Applications → Redirects.
- **Branding**: WorkOS → Branding has the KRNL OS name, logo and favicon, for the sign-in
  emails. A custom WorkOS domain (to send from krnl.studio) costs $99 a month and is not set up.

Everyone's first sign-in after the move re-links their existing account by email (see
`users.ensure`): only when the token says the email is verified, and only for an account
last used with the former environment. The old sign-in stays in `previousTokenIdentifier`.
`WORKOS_CLIENT_ID` on Vercel lists both clients, new first, so tokens from either verify while
people move over. Once everyone has signed in again, drop the old client from it.

To rotate a provider secret: add a new one at Google or GitHub, store it with
`vault add Atlas GOOGLE_OAUTH_CLIENT_SECRET` (or `GITHUB_...`), paste it into WorkOS →
Production → Authentication → Providers, then delete the old one at the provider.

## Security headers

Every page and response carries a Content-Security-Policy (scripts from this site only, no inline
script), `Strict-Transport-Security` (a year, `includeSubDomains`, no preload), `Referrer-Policy:
strict-origin-when-cross-origin`, `X-Content-Type-Options: nosniff`, a `Permissions-Policy` that
switches off camera, microphone, location and the like, and `X-Frame-Options: SAMEORIGIN`. Pages
also override Vercel's default `access-control-allow-origin: *` with KRNL OS's own address.

The values live in `hub/shared/securityHeaders.ts`. `hub/vercel.json` cannot import it, so it holds
a copy, and `tests/security-headers.test.ts` fails, printing the rules to paste, when the two differ.
The verify skill's dev server sends the same headers (`hub/server/vite.ts`), so
`atlas-verify.mjs run .claude/skills/verify/journeys/csp.mjs` shows any violation before deploy.

- The dev mode frame (`/api/devmode/frame`) and the public form pages (`/api/forms/`) send their own,
  narrower policy from their functions, so `vercel.json` leaves them out; two policies would both apply.
- A new place the app loads from (another font host, an embed, an analytics script) needs a line in
  `contentSecurityPolicy()` or the browser blocks it. Connections go to this site and Supabase Realtime
  (`*.supabase.co`) only; pictures may come from any https address (link previews, avatars).
- Vercel's preview toolbar (the comment widget on preview deployments) loads from `vercel.live` and is
  blocked by this policy. Production does not use it.

## Pages anyone can open

Three things answer without a sign-in and cost a database read: a public form page, the dev mode frame
and, for sending, a form's answers. Each is limited in code, per network address (the one Vercel reports,
`server/clientAddress.ts`), with no variable:

| Page | Limit | Where |
|---|---|---|
| Opening a form (`GET /api/forms/<token>`) | 60 a minute | `convex/publicLimits.ts` |
| The dev mode frame (`GET /api/devmode/frame`) | 60 a minute | `convex/publicLimits.ts` |
| Sending a form (`POST /api/forms/<token>`) | 10 a minute from one address, 100 a minute to one form | `convex/databaseFormLimits.ts` |

A refused request is a 429 with `Retry-After`. The limits stop one address from using the database as a
free service. A flood from many addresses at once is for the platform: turn on Vercel's Attack Challenge
Mode or add a firewall rule for `/api/forms/` and `/api/devmode/frame` if it ever happens. The public
changelog is not served from here; it is what changed?, which has its own limits.

### Privacy, Terms, Refunds, DPA, Security, Pricing and Contact (KOB-16)

The legal pages are in `hub/src/pages/legal/*.md` and render at `/privacy`, `/terms`, `/refunds`,
`/dpa`, `/security`, `/pricing` and `/contact`. They describe selling through Dodo Payments as merchant
of record. Dodo's verification reviews the live site: a visitor with no account must be able to reach
Pricing, Terms, Privacy, Refunds and Contact from the footer. Production hides these routes and links
while `LEGAL_LIVE` in `hub/shared/legal.ts` is `false`, and with them the KRNL Cloud guides (`/docs`,
`/docs/billing`, `/docs/export`), the download page (`/download`) and the pricing section of the landing
page, which are drafts too. While hidden, `/download` and the three guides say they are not published yet
(the download page still points at the releases on GitHub), so a link to them is no dead end. It is `false`
until Rohit turns it on. Local development and the verify
skill's dev server show the pages with a draft note; `up --built` shows production's view.

Complete the lawyer review first, then set `LEGAL_LIVE = true` to publish the pages (and change the
test in `hub/tests/pricing.test.ts` that holds it off). Anyone signed in who has yet to accept the current
`TERMS_VERSION` then sees "Before you go on", on os.krnl.studio and on any remote home. The desktop app's own
Local home never asks: it is no service, and has no account to accept them for. `users.acceptTerms` records the version and time
on their account. Raise `TERMS_VERSION` when the Terms change in a way people must accept again.

## Check it

```sh
node scripts/smoke.mjs https://os.krnl.studio
```

It checks the app shell, deep links, the board engine, the agent files, `/api/health` (it must
name its commit), `/api/config`, that a file under `/assets` that does not exist is a 404 that is not
cached, not the app shell, and the security headers below. By hand: sign in, open a chat and send a message, change an issue's status,
type in a doc, and mention an agent to start a run on a connected device (the app asks first: confirm it).

## Read-only checks on production

Never run a session-level `set` through the pooler, and above all never
`set default_transaction_read_only = on`. The transaction pooler (port 6543) hands the same
database connection to whoever comes next, so the setting outlives your session. Once it stayed
on the app's only pooled connection and every write failed with "cannot execute INSERT in a
read-only transaction" for 100 seconds (KOB-50). The engine now begins every write transaction
`read write`, which overrides a leaked setting, but do not rely on that.

`set session characteristics as transaction read only` is the same setting under another name. On
29 Oct a read-only check that began with it left one pooled connection read only for over half an
hour. Writes still committed, but the Realtime notices sent after them were dropped: `realtime.send`
only warns when its insert fails, so nothing errored, while runners waited for their next poll and
open pages stopped updating. Notices now go out in a `read write` transaction as well, and the app
logs Postgres warnings (`[postgres] …` in Vercel's logs). To find a leaked connection, open about
25 connections as `atlas_app` at once and read `current_setting('default_transaction_read_only')`
on each; `reset default_transaction_read_only` on the one that says `on` clears it.

Two safe ways to look at production data:

1. In one transaction, which ends with your statements and leaves nothing behind:

   ```sql
   begin read only;
   select count(*) from atlas.documents;
   commit;
   ```

2. As the role `atlas_readonly`, which can read schema `atlas` and nothing else, and is read only
   by its own definition. Create it once, as `postgres` in the Supabase SQL editor, with a
   generated password you then keep in the vault next to `ATLAS_DATABASE_URL`:

   ```sql
   create role atlas_readonly login noinherit password 'SET-A-GENERATED-PASSWORD';
   alter role atlas_readonly set search_path = atlas;
   alter role atlas_readonly set default_transaction_read_only = on;
   alter role atlas_readonly set statement_timeout = '30s';
   alter role atlas_readonly connection limit 3;
   grant usage on schema atlas to atlas_readonly;
   grant select on all tables in schema atlas to atlas_readonly;
   -- Tables that `npm run db:migrate` adds later (it runs as atlas_app) are readable too.
   alter default privileges for role atlas_app in schema atlas grant select on tables to atlas_readonly;
   ```

   Every table in the schema has row level security on and no policy, which shows a role that
   does not own the tables no rows at all (a count of 0, and `pg_dump` refuses). Give the role a
   select-only policy on each table. Run this as the owner (`postgres` or `atlas_app`), and again
   after a deploy adds a table:

   ```sql
   do $$
   declare t text;
   begin
     for t in select tablename from pg_tables where schemaname = 'atlas' loop
       execute format('drop policy if exists atlas_readonly_select on atlas.%I', t);
       execute format('create policy atlas_readonly_select on atlas.%I for select to atlas_readonly using (true)', t);
     end loop;
   end $$;
   ```

   It reads every table in the schema, secrets and sign-in records included, so treat its
   connection string like `ATLAS_DATABASE_URL`. Use it for queries, `pg_dump` (with
   `--enable-row-security`, which pg_dump leaves off by default) and anything a person or agent
   only needs to look at. It can connect through the pooler like any other role, and its
   read-only default is a setting on the role itself, so it does not leak to anyone else.

## Watching it

### Is it up?

`.github/workflows/uptime.yml` asks `https://os.krnl.studio/api/health` and
`https://changes.krnl.studio` whether they answer (an address that fails is asked again 20 seconds
later). A run that finds one down fails. When the run before it failed too, it opens an issue labelled
`outage`, or adds a comment to the one already open when something else has gone down; a run where
both answer comments "answering again" and closes the issue.

It ships **manual-only**: start it from the Actions tab (Run workflow). The schedule in the file is
commented out (`*/15 * * * *`) because every run of a private repository bills a whole minute, about
2,900 minutes a month at that rate, and where it runs is still to be decided. To turn it on, uncomment
the `schedule:` lines. It needs no secrets and only public addresses, so the file can move unchanged
to a public status repository, where Actions minutes are free.

### Old tabs and missing files

A file under `/assets` that the build does not have (a tab opened before a deploy asks for the old
hashed names) is a plain 404 with `cache-control: no-store`. It used to be the app shell, served as
JavaScript or CSS with the year-long cache that hashed files get, which kept a broken page broken.
`vercel.json` sends only missing files to the function (Vercel serves the files that exist itself).
Check it after a deploy:

```sh
curl -sI https://os.krnl.studio/assets/nope.js | grep -i -E '^(HTTP|cache-control)'
```

It should say `404` and `cache-control: no-store`. The browser reloads once on its own when a page
fails to load for this reason (`src/lib/chunkReload.ts`).

### Errors the app reports

The browser's error boundaries (`ErrorBoundary`, `PanelBoundary`) send what they catch to
`POST /api/client-error`, and an RPC call that fails with a server error (anything but an error a
function threw on purpose) is recorded by the server. Both land in the table `clientErrors`
(`convex/clientErrors.ts`):

- One row per error, by fingerprint (source, workspace, page or function, and the message with its
  numbers flattened), with a count and first and last seen. At most 1,000 rows are kept (which one
  goes is below, under the digest).
- Only the message (cut to 500 characters) and the page or function path are stored. Both are
  scrubbed first: addresses, ids and long tokens, query strings, and the value a validation error
  quotes are replaced. No stack and no page content, but a name in the message itself is kept: the
  rules cannot tell one from other words. `workspaceId` is kept only when the sender is a
  member of it, so a report cannot name another workspace's id.
- Limits: 10 reports a minute per person (per address when signed out), 4 KB a report, and a server
  instance reports the same server error once every 30 seconds, with how many it held back as the
  count, and at most 30 server errors a minute in all. A stale tab after a deploy and the errors functions throw on purpose are not reported.

Read them in the Supabase SQL editor, or as the read-only role under
[Read-only checks on production](#read-only-checks-on-production):

```sql
select to_timestamp((doc->>'lastSeen')::bigint / 1000) as last_seen,
       doc->>'source' as source, (doc->>'count')::int as times,
       doc->>'route' as route, doc->>'message' as message
  from atlas.documents
 where tbl = 'clientErrors'
 order by (doc->>'lastSeen')::bigint desc
 limit 30;
```

`npm run db:migrate` creates the indexes of the table (`npm run deploy` runs it).

Once a day, owners hear about them in the inbox (`digest` in `convex/clientErrors.ts`, run by the
five-minute `/api/jobs` cron at its first run after 03:00 UTC, 08:30 in India):

- Each workspace's owners get one item, **App errors**, about the errors that named their workspace:
  how many errors and how often since the last digest, and the three most frequent by page or
  function and message, each cut short so all three fit the preview. Every owner who is a person
  and still a member gets it. Admins, members and agents get nothing.
- Errors that name no workspace (every server error, and a page outside a workspace) go to the
  owners of the workspace in `ATLAS_ERRORS_WORKSPACE`. On production that is the workspace KRNL OS
  Build is in. Without it they are only in the table. Their text can come from anyone, signed in or
  not, so the item names only the function for a server error ("a server function" if its path is
  not one the router accepts) and says "a page outside a workspace" for the rest, with no message.
  Read the message in the table.
- One run tells at most 25 workspaces. The next runs of the cron, five minutes apart, tell the rest.
  The day's row in `errorDigests` keeps which workspaces have been told, so each is told at most once a
  day: errors it has after that wait for the next day. Errors in one not told yet are picked up by the
  next run while the day's digest is still going. Once a run finds nobody left to tell, the day is
  done, and errors after that wait for the next day.
- An error counts as told once a digest has run, sent or not, so a day without new errors sends
  nothing, and setting `ATLAS_ERRORS_WORKSPACE` later does not bring back old ones.
- The table keeps 1,000 errors. When a new one pushes one out, it is the oldest one owners have heard
  all of. Only when every row has something untold (a new error, or one seen again since its digest)
  does the oldest go regardless.
- The first digest after this was turned on covers every error still in the table, with its whole
  count.
- The table `errorDigests` keeps each day the digest ran, with how many errors it told and the ids of
  the workspaces it told, for 90 days.

## Backups

`.github/workflows/backup.yml` runs in GitHub Actions:

- **Every night (02:17 UTC)**: `pg_dump --format=custom --schema=atlas` of the production database,
  checked (not empty, has the documents table), uploaded to R2 as `backups/atlas/atlas-YYYY-MM-DD.dump`
  with `atlas-YYYY-MM-DD.dump.counts` (rows per table just after the dump) beside it. Copies from
  before the last 30 days are removed; nothing else in the bucket is touched. A few minutes a night.
- **On the 1st of each month (03:47 UTC)**: restores the newest copy into a throwaway Postgres in the
  job, with any error failing it, and checks every table has at least the rows counted after the dump
  (2% and 5 rows of slack for changes in between). It also fails if the newest copy is more than three
  days old, which means the nightly run has stopped.
- A failed run opens an issue labelled `backup`; the next good run closes it. Both can also be run by hand
  (Actions → Backup → Run workflow, choose `backup` or `restore-check`).

It runs once these Actions secrets exist (repository settings → Secrets and variables → Actions);
until then each run fails at its first step and names the missing ones:

| Secret | What |
| --- | --- |
| `BACKUP_DATABASE_URL` | A Postgres address that can read the `atlas` schema. Use the **direct** or **session-mode** connection, not the transaction pooler, and the `atlas_readonly` role from [Read-only checks on production](#read-only-checks-on-production) rather than `atlas_app`. The dump needs that role's select policies and `--enable-row-security`, which the workflow passes |
| `R2_BUCKET` | The bucket for the copies, under `backups/atlas/`. A bucket of its own, not the one holding the files |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | An R2 API token with read and write on that bucket and nothing else |
| `R2_ACCOUNT_ID` | Or `R2_ENDPOINT`, the full `https://` address |

A copy holds everything in the database, sign-in records and linked-service credentials (sealed with
`WHAT_CHANGED_ENCRYPTION_KEY`) included, so treat the bucket like the database. It does **not** hold
file bytes that live in R2 (`R2_*` set on Vercel): those stay in the files bucket and are as safe as
that bucket is (turn on object versioning there if you want deletions to be recoverable).

To restore by hand from a copy (into an empty database, with Postgres 17 tools):

```sh
aws s3 cp s3://$R2_BUCKET/backups/atlas/atlas-2026-10-24.dump . --endpoint-url "$R2_ENDPOINT"
pg_restore --list atlas-2026-10-24.dump | grep -v ' POLICY ' > restore.list
pg_restore --use-list restore.list --dbname "$TARGET_DATABASE_URL" --no-owner --no-privileges --exit-on-error atlas-2026-10-24.dump
```

Leaving the policies out is for a target without the `atlas_readonly` role. Then point
`ATLAS_DATABASE_URL` at it, run `npm run db:migrate`, and check with `scripts/smoke.mjs`.

## Deleting workspaces and accounts (KOB-17)

People do both themselves, in Settings → General. Each asks for the name typed (the workspace's, or the
account's email address) and a sign-in from the last 10 minutes. Anyone whose sign-in is older is offered
`/signin?again=1`, which signs them in afresh and brings them back to the dialog. The server notes when each session
began in `signIns` (the WorkOS `sid`, kept a day), from `server/session.ts`.

- **A workspace**: only an owner can ask, and not while any of its projects is linked to what changed?
  (unlink first). For 14 days it is read-only for everyone (`lib/access.ts` caps every permission at
  view), its device keys, MCP connections and room codes stop, and the other owners hear of it in their
  inbox. Any owner can cancel, in Settings or from the banner. On the day `workspaceDeletion.due` fails
  its unfinished runs and purges it (`lib/purge.ts`), file bytes in R2 or Postgres included.
- **An account**: refused while its owner is the only owner of a workspace others are in. For 7 days it
  reaches nothing and its devices' agents get no access; signing in shows only "Keep my account" and
  "Sign out". On the day `accountDeletion.due` settles 20 memberships a call: a workspace nobody else
  is in goes with it, and in the others the member becomes "Deleted user" and what they wrote stays.
  Then the user row, History and connections are purged and `deleteLogin` deletes the WorkOS user with
  `WORKOS_API_KEY`, trying again each hour for a day if WorkOS refuses.

Each purge leaves one row in `deletions` (what kind, its id, when), and nothing of what was in it. The
nightly copies under [Backups](#backups) still hold the rows for up to 30 days, which the app says when
someone deletes. What is waiting, read-only:

```sql
select tbl, id, doc->'deletion'->>'at' as at from atlas.documents
where tbl in ('workspaces', 'users') and doc ? 'deletion';
```

## History saved before secrets were taken out (KOB-62)

KRNL OS takes passwords and keys out of every history message, session title and label as it arrives
(`hub/public/agent/atlas-redact.mjs`, called from `hub/convex/history.ts`). Text saved before that, or
before a rule was added, is cleaned by `hub/scripts/rescrub-history.ts`. Run it once after the deploy
that holds it, and again whenever a rule is added to `atlas-redact.mjs`.

From `hub/`, with `ATLAS_DATABASE_URL` loaded as in [Deploy](#deploy):

```sh
npm run history:rescrub -- --dry-run     # counts what would change, writes nothing
npm run history:rescrub                  # cleans it
```

- It walks sessions (with their titles, labels, decisions and map rows) and then messages, 100 rows a
  page by default (`--page-size`, at most 200; a page also stops after 4 million characters of text).
  It prints the database host, counts for each page and totals. It never prints a message, a title or an id.
- It writes only the rows that change, so a clean row is not touched, and a second run changes nothing.
  It can be stopped at any point and started again. `--state FILE` also keeps where each table has got
  to, so a stopped run carries on there instead of from the start.
- Check the dry run against the database: the scanned totals should equal
  `select tbl, count(*) from atlas.documents where tbl in ('historySessions', 'historyMessages') group by tbl`.
  A smaller total means rows were missed; stop and look before running it for real.
- It does not announce its changes on Realtime. A History page that is open shows the cleaned text when
  it next loads.
- It can only take out what the rules recognise (see the note at the top of `atlas-redact.mjs`).

## Devices

A device paired before the move points at the old Convex address. Once, on that machine:

```sh
curl -fsSL https://os.krnl.studio/agent/update.sh | sh
```

It downloads the current kit, repoints `~/.atlas/agent.json` and restarts the runner and
history watcher. The device keeps its key.

Only orchestrator sessions should keep `atlas-watch.mjs` running under Monitor:

```sh
node ~/.atlas/atlas-watch.mjs --agent "<atlas name>" --project "<project>" --role orchestrator
```

It wakes on mentions, replies in threads the agent has joined, and unaddressed questions
for the orchestrator. Other messages wait for the next `messages` call. `--all` restores
every other author's post. Add `--digest 15m` (or `1h`) for a compact board digest;
addressed messages still wake immediately unless `--digest-only` is set.
Other agents finish and stop: an @mention, a person's or another agent's, summons a fresh run
through the device's runner (agent hand-offs: `docs/folders.md`, "Agents handing off"). Check in on each run; `checkin {full: true}` opts into complete inbox text,
issues, other agents and usage guidance.

### Agent kit updates

After one manual update (`update.sh` above; on Windows, in PowerShell,
`& ([scriptblock]::Create((irm https://os.krnl.studio/agent/setup.ps1))) -Update`), a device keeps
its kit (`~/.atlas`) up to date by itself. The Agents page shows those commands for a device that
reports no kit version.

- Every deploy publishes `/agent/kit.json` (each kit file's sha-256 and a version, the first 12
  hex characters of one sha-256 over all of them) and `/agent/kit.sig`, an ed25519 signature over
  kit.json made with `ATLAS_KIT_SIGNING_KEY`. The public key is pinned in
  `public/agent/atlas-kit.mjs`. `npm run deploy` checks the published kit the way devices do
  (`node scripts/smoke.mjs <site> --kit`) once the site is up.
- The runner reports its kit version and platform with every poll (Agents → Devices shows the
  version). It checks for a new kit 30 to 90 seconds after it starts, every 6 hours after that, and
  at once when someone presses **Update** on the Agents page (owners, admins and whoever connected
  the device). The press is stored on the device key, which the runner's live subscription already
  reads, so it arrives with no extra polling. Each press is acted on once, including one made while
  the runner was off (`~/.atlas/kit-request` holds the last one handled).
- A kit is applied only if the signature verifies against the pinned key and every downloaded
  file (2 MB at most) matches kit.json. Files land as `.new` and are flushed to disk, all are
  checked, and only then renamed into place, the runner last, under a journal (`kit.pending`). A
  runner that dies part way finishes the swap from the journal the next time it starts
  (`atlas-kit-recover.mjs`, which it loads before anything else). Any other failure leaves the
  current kit untouched; a failed update is tried again in 5 minutes, up to 3 times, then at the
  next 6-hourly check.
- A kit signed earlier than the installed one, or than `MIN_SIGNED_AT` in atlas-kit.mjs, is
  refused. So after a **Vercel rollback** (which serves an older deployment's kit.json) devices
  that already updated keep their kit and refuse the old one. To really go back, deploy the older
  commit with `npm run deploy`, which signs it afresh.
- It is applied only when no run is going (a run is never stopped for an update). After Update is
  pressed, new runs wait in the queue until the kit is in; a scheduled update waits for a quiet
  moment instead. The runner then exits with code 75 and its service manager starts it on the new
  code: systemd (`Restart=always`), launchd (`KeepAlive`), and on Windows the scheduled task's loop
  (`setup.ps1`). Under a Windows task made by an older setup.ps1, which would not restart it, the
  runner starts its own replacement and exits. The history watcher (between import passes) and
  board feeds (atlas-watch starts them again) restart when `~/.atlas/kit-version` changes. MCP
  servers load per session, so new sessions get the new code.
- `"autoUpdate": false` in `~/.atlas/agent.json` makes the scheduled checks only report; the kit
  then changes only when someone presses Update.
- **The `krnl-os` MCP server.** The kit's tools are registered in the person's own Claude Code and
  Codex as `krnl-os`, with no `atlas_` prefix on the tools. A device set up before the rename has
  them as `atlas`. Each time the installed kit's runner starts (so right after it updates itself),
  `atlas-mcp-register.mjs migrate` adds `krnl-os` and removes the old `atlas` entry, but only when that
  entry is ours: a user-scope stdio server that runs node on `~/.atlas/atlas-mcp.mjs`, with no
  environment of its own and not switched off. Someone else's `atlas`, a customised one, or a
  `krnl-os` that does not run this kit is left exactly as it is, and the old entry stays until
  `krnl-os` is confirmed. It uses `execFile` with argument lists, never a shell, does nothing when
  there is nothing to move, and skips a CLI that is missing. The old `atlas_*` tool names still answer
  on both servers, unlisted, until 2027-01-31 (approved by Rohit).

**Rotating the signing key.** Devices trust only the key their installed `atlas-kit.mjs` pins, so a
new key has to arrive inside a kit signed by the old one:

1. Make a new key pair (`node -e` with `crypto.generateKeyPairSync('ed25519')`; private key as
   base64 PKCS8 DER, public key as base64 SPKI DER), store the private key with
   `vault add Atlas ATLAS_KIT_SIGNING_KEY_NEXT`.
2. Put the new public key in `KIT_PUBLIC_KEY` in `public/agent/atlas-kit.mjs` and deploy with the
   **old** key as usual, but with `npm run deploy -- --rotate`: kit-sign normally refuses a key that
   differs from the pinned one, and the kit check after deploying is skipped (it would check
   against the new pinned key).
3. Leave that kit up until every device shows it (Agents → Devices), then make the new key
   `ATLAS_KIT_SIGNING_KEY` in the vault and deploy normally. A device that missed the
   transition refuses later kits and needs the manual update once.

## If something breaks

- **Function errors**: Vercel → `<vercel-project>` → Logs (or `vercel logs os.krnl.studio`).
- **Live updates stop** but saving works: check that `select atlas_private.announce_private('{"tables":[]}'::jsonb, 'probe')`
  raises no warning as `atlas_app` (`npm run db:migrate` prints this check).
- **Restore from the Convex export** into an empty schema:
  `ATLAS_DATABASE_URL=... npx tsx scripts/import-convex.ts <unzipped export> --skip-history`.
- One-time database setup (role, schema, the announce function) is in
  `hub/supabase/atlas-provision.sql`.
