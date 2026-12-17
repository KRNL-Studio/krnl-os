# Moving os.krnl.studio to the Rust core

This is the runbook for the one evening when os.krnl.studio moves from the legacy app (Vercel and
Supabase, `hub/server`) to `krnl-serve` on Fly.io. Follow it in order. Each step says what to run,
what to check, and what to do if the check fails. If a check fails and this page does not say what
to do, stop and [roll back](#rolling-back).

What moves: the workspace, its members, everything in it, and each member's inbox. What does not:
see [What each person has to redo](#what-each-person-has-to-redo). A workspace's history before the
move stays in the legacy database, which is kept read only until the end of the waiting period.

The tools:

| What | Where |
|---|---|
| The data steps, each checked and re-runnable | `krnl/tools/cutover/cutover.sh` |
| The checks it runs (also runnable alone) | `krnl/tools/cutover/check.mjs` |
| The legacy app's write freeze | `ATLAS_WRITE_FREEZE=1` (`hub/server/freeze.ts`) |
| Production's Fly config | `fly.prod.toml` |
| A full rehearsal on one machine, with no production data | `krnl/tools/cutover/rehearse.sh` |

Setting up a Fly app, backups and the restore drill are in [docs/fly.md](fly.md). This page uses
them and does not repeat them.

## 0. The decisions first

The owner has decided D2. Settle the remaining decisions before the move.

| | Decision | What waits on it |
|---|---|---|
| D1 | Who else is on os.krnl.studio. A hosted core serves one WorkOS organisation (`KRNL_WORKOS_ORG_ID`) or one person (`KRNL_WORKOS_SUBJECT`) | Which workspaces move (this page moves one, `KRNL_CUTOVER_WORKSPACE`; for each other workspace that moves to its own core, run steps 2.2 to 2.5 again with a work folder and a Fly app (1.3) of its own), the WorkOS setting, whether deleting an account deletes its WorkOS login (1.4: never with more than one core on one WorkOS environment), and the notice to people whose workspace does not move |
| D2 | Decided. Carry paired computers, workspace API keys and published form links | Work package 7 is built. Step 2.2 carries them and checks the counts |
| D3 | Sign-in page: WorkOS AuthKit's hosted page, or port KRNL OS's own email code page | Nothing here, if AuthKit. If port, work package 13 comes first |
| D4 | Companion apps (what changed?, what's true?): keep their links, or let them lapse | The `WHAT_CHANGED_*` and `WHATS_TRUE_*` secrets in step 1.3. Their sealed links do not move (the export removes them), so each project links again either way. With `WHAT_CHANGED_ENCRYPTION_KEY` set, the core seals and opens what changed? links with the legacy app's own key, so a project links again with a product token pasted from what changed? (Enable releases is not ported); without it, linking is refused as "not configured" |
| D5 | Personal session history and saved list filters: accept the loss, or build a move for them | Nothing here, if accepted |
| D6 | The production Fly app: reuse `krnl-os-next`, or make a new one | `APP` below. `fly.prod.toml` names no app, so every `fly` command here passes `-a "$APP"` |

## What each person has to redo

Everyone signs in again once after the move, at the WorkOS sign-in page (the session cookie is a
new one). WorkOS gives each person their old account by their verified email, so every member must
be in the WorkOS organisation first (step 1.4).

| What | What to do |
|---|---|
| The Terms of Service | Agree again on "Before you go on" at first sign-in. The export carries each person's name, email and avatar only. The legacy database keeps the record of agreement until it is deleted |
| A paired computer (the runner, the local MCP server, the history import) | Pair again if no agent has checked in yet or the agents no longer identify the paired device. Otherwise it keeps its key and downloads the kit the core signs |
| An agent given a workspace API key | Nothing. Its project limits and expiry stay the same. Revoked and expired keys still fail |
| A published form | Keep using the shared link. The editor shows whether the link is on or off, with no URL to copy. Keep a copy before the move if you need one. "Regenerate link" gives you a new URL and stops the old one working immediately |
| A remote MCP connection (Claude, ChatGPT, Claude Code over HTTP) | Remove the connector and add `https://os.krnl.studio/api/mcp` again, then approve it |
| A room code | An admin makes a new code and shares it |
| A browser allowed to pin comments on a project's site | Allow it again from the site |
| A run or work queue job open at the freeze | Start it again. Open work stays aside so nothing runs twice |
| A project linked to what changed? or what's true? | Link it again (D4) |
| Saved filters on a list and personal session history | These do not move (D5) |

If someone has asked to delete their account, their device keys, workspace keys and public form
links stay off. The forms remain as drafts.

Write the message to members from this table and send it before the freeze (step 2.1).

## 1. Before the evening

Do all of this on earlier days. None of it changes what users see.

### 1.1 The rehearsal

Run the whole move once on a machine with no production data. It needs the verify skill's test
Postgres (`.github/ci/postgres.sh start` or `docker start atlas-test-pg`), `npm ci` in `hub/`
with Playwright's Chromium, and the Rust toolchain:

```sh
krnl/tools/cutover/rehearse.sh /tmp/cutover-rehearsal
```

It ends with `rehearsed: every step passed`. Its screenshots are in
`/tmp/cutover-rehearsal/evidence`. The same steps then run once more with production's data on a
drill app ([docs/fly.md, Restore drill](fly.md#restore-drill)), which is the owner's to do.

### 1.2 The freeze build

The legacy app freezes only if the running build has the freeze in it. Production runs an older
commit than `main`, so the freeze is put on top of that commit, deployed with the freeze off, and
turned on in the evening. From the repository, on the machine you deploy from:

```sh
curl -s https://os.krnl.studio/api/health   # note "commit": the build production runs (8eb37618 on 16 Dec)
git fetch origin
git worktree add ../krnl-os-freeze <that commit>
cd ../krnl-os-freeze
git cherry-pick <the commit "Legacy app: a write freeze for the move to the core">
cd hub && npm ci
npx vitest run server/freeze.test.ts        # needs the test Postgres (hub/AGENTS.md)
npm run typecheck
vault inject Atlas .env.deploy --format shell && . ./.env.deploy && rm .env.deploy
npm run deploy                              # as docs/go-live.md says; ATLAS_WRITE_FREEZE is not set yet
```

Check: `curl -s https://os.krnl.studio/api/health` names the new commit and has no `"frozen"`. Use
the app for a minute: nothing has changed for anyone.

If the cherry-pick does not apply, do not resolve it by hand on the evening: ask for a freeze commit
made for that base, and test it the same way.

Note the deployment's URL in the Vercel dashboard. It is the unfrozen build that a rollback goes
back to.

### 1.3 The Fly app and its secrets

`APP` is the D6 app. If D6 makes a new app, create it as [docs/fly.md, First deploy](fly.md#first-deploy)
steps 1 to 3 say, but with `fly.prod.toml`, and create its volume with the name that file mounts:

```sh
export APP=<the D6 app>
fly apps create "$APP" --org krnl-studio                       # only for a new app
fly volumes create krnl_os_data -a "$APP" --region sin --size 3
```

If D6 reuses `krnl-os-next`, the pilot's own volume (`krnl_data`) stays as it is and is not used:
`fly.prod.toml` mounts `krnl_os_data`. The pilot's workspace is then no longer served; keep its
volume until you have decided what to do with it.

Make a new database key for production and keep it in VaultOS (project `Atlas`) before anything
uses it: `openssl rand -hex 32`. Without that exact key no backup can be restored.

Stage the secrets (values from VaultOS; type them at a prompt or load them from a protected file,
never on the command line):

| Name | Value |
|---|---|
| `KRNL_DB_KEY_HEX` | The new production database key |
| `KRNL_WORKOS_CLIENT_ID`, `KRNL_WORKOS_API_KEY` | The WorkOS application production signs in with |
| `KRNL_WORKOS_ORG_ID` (or `KRNL_WORKOS_SUBJECT`, by D1) | The organisation whose members it serves |
| `KRNL_ADMIN_TOKEN` | A new random token (`openssl rand -hex 32`). It fences the core in a rollback |
| `KRNL_S3_ENDPOINT`, `KRNL_S3_BUCKET`, `KRNL_S3_PREFIX`, `KRNL_S3_ACCESS_KEY_ID`, `KRNL_S3_SECRET_ACCESS_KEY` | Production's R2 bucket, a prefix of its own, and a token for that bucket only |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_WEBHOOK_SECRET` | The same values Vercel has, so the GitHub App keeps working on the same paths |
| `ATLAS_DEVMODE_KEYS` | The same value Vercel has |
| `CRON_SECRET` | Any new random value. It opens `/api/health?deep=1` |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | The same values Vercel has |
| `WHAT_CHANGED_ORIGINS`, `WHAT_CHANGED_ENCRYPTION_KEY`, `WHATS_TRUE_ORIGIN`, `WHATS_TRUE_ORIGINS`, `WHATS_TRUE_SECRET`, `WHATS_TRUE_ENCRYPTION_KEY` | By D4: the same values Vercel has, or none. Keep each key exactly as Vercel has it, so a link sealed by either app opens on the other: after a rollback, or if a later move carries the sealed links. A desktop core never reads `WHAT_CHANGED_ENCRYPTION_KEY`; a hosted one does. `/api/health?deep=1` names a key that is not 32 bytes |

```sh
fly secrets import -a "$APP" --stage < /secure/prod.env
fly secrets list -a "$APP"       # names only: check each one above is there
```

`KRNL_S3_LEGACY_BUCKET` is not needed: the export carries every file's bytes.

The device kit key is not a secret of the app. The image signs the kit when it is built, with
`ATLAS_KIT_SIGNING_KEY` (the key the legacy deploy signs with) given to the build only (step 2.4), so
it is in no image layer and in no running process.

### 1.4 WorkOS

In the WorkOS dashboard, for the application production uses:

- Add the redirect URI `https://os.krnl.studio/auth/callback`.
- Add every member of the moving workspace to the organisation (D1), with the email they use in KRNL
  OS, verified. A member who is not in it cannot sign in after the move.
- Note the owner's WorkOS user id (`user_...`). The data steps give the owner's rows to it.
- Decide whether a deleted account's WorkOS login is deleted too, as the legacy app does. The core
  does it only with `KRNL_WORKOS_DELETE_LOGINS = "1"` in `fly.prod.toml`'s `[env]`, which is off as
  shipped. A WorkOS login is the person's across the whole WorkOS environment, so turn it on only if
  this is the one KRNL OS core and the one app that signs people in with this environment. If another
  workspace moves to a core of its own with the same environment (D1), or another app uses it,
  someone who deletes their account on one would lose their sign-in on the other. Left off, a deleted
  account's login stays in WorkOS: remove it in the WorkOS dashboard if you want it gone.

### 1.5 Certificates and DNS

Certificates first, so they are ready before any traffic moves:

```sh
fly certs add os.krnl.studio -a "$APP"
fly certs add www.os.krnl.studio -a "$APP"
fly certs add atlas.krnl.studio -a "$APP"
fly certs show os.krnl.studio -a "$APP"   # and the other two
```

For each name, add the `_acme-challenge` CNAME that `fly certs show` prints (Cloudflare, DNS only).
That proves the name to Fly's certificate authority without moving it. Check later that each
certificate says it is issued.

Then, in Cloudflare:

- Write down the current records for `os.krnl.studio`, `www.os.krnl.studio` and
  `atlas.krnl.studio` exactly (type, value, proxied or not). The rollback puts them back.
- Lower their TTL to 60 seconds a day ahead, so the move and a rollback both take effect quickly.

### 1.6 The machine that runs the data steps

A trusted computer of the owner's, with an encrypted disk and no other users, not a server:

```sh
git switch <the branch or tag with this page>
cd hub && npm ci && cd ..
cd krnl && cargo build --release --locked -p krnl-import -p krnl-api --bin krnl-import --bin krnl-serve && cd ..
```

Keep a file of settings for the evening, mode 0600, outside the repository (values from VaultOS):

```sh
export KRNL_CUTOVER_DIR=/secure/cutover            # the work folder; delete it when the waiting period ends
export KRNL_CUTOVER_WORKSPACE=<the legacy workspace id>
export KRNL_CUTOVER_OWNER_EMAIL=<the owner's email in KRNL OS>
export KRNL_CUTOVER_OWNER_SIGN_IN='workos|<the owner WorkOS user id>'
export KRNL_EXPORT_DATABASE_URL=<a read-only Postgres URL for the Supabase database>
export KRNL_CUTOVER_REMOTE=1
export R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... R2_BUCKET=...   # as Vercel has them, if files are on R2
export KRNL_DB_KEY_HEX=<the new production database key>
export KRNL_BIN=$PWD/krnl/target/release
export KRNL_BLOB_BACKEND=s3 KRNL_S3_REGION=auto
export KRNL_S3_ENDPOINT=... KRNL_S3_BUCKET=... KRNL_S3_PREFIX=... KRNL_S3_ACCESS_KEY_ID=... KRNL_S3_SECRET_ACCESS_KEY=...
export CRON_SECRET=<the core's, from 1.3> KRNL_ADMIN_TOKEN=<the core's, from 1.3>
```

The two checks by hand that need a token (2.5, and the rollback after DNS moved) read it from a file,
so it is not on a command line. Make the files once, after loading the settings (`printf` is part of
the shell, so this puts nothing in the process list):

```sh
mkdir -p -m 0700 "$KRNL_CUTOVER_DIR"
(umask 077
 printf 'Authorization: Bearer %s\n' "$CRON_SECRET" > "$KRNL_CUTOVER_DIR/cron.header"
 printf 'Authorization: Bearer %s\n' "$KRNL_ADMIN_TOKEN" > "$KRNL_CUTOVER_DIR/admin.header")
```

Then run `krnl/tools/cutover/cutover.sh preflight`. Every line says `ok`. It prints names only,
never values.

### 1.7 Tell people

A day ahead, tell people when the move starts and that KRNL OS will be read only for about an
hour. Explain [what each person has to redo](#what-each-person-has-to-redo). Ask form owners to
save a copy of any link they will want to share again. Ask anyone with an agent run going to
let it finish before the move.

## 2. The evening

Load the settings file in one terminal and keep it open. Write down the time at each step.

### 2.1 Freeze the legacy app

1. On the Agents page, check no run is going. Runs that are still open move in kept aside.
2. Set the variable on Vercel, Production only, then deploy the freeze build again (step 1.2), in a
   second terminal so the settings file's values stay out of it:

   ```sh
   cd ../krnl-os-freeze/hub
   vercel env add ATLAS_WRITE_FREEZE production     # value: 1
   vault inject Atlas .env.deploy --format shell && . ./.env.deploy && rm .env.deploy
   npm run deploy
   ```

3. Check:

   ```sh
   krnl/tools/cutover/cutover.sh frozen https://os.krnl.studio
   ```

   It prints `/api/health: ok true, frozen true` and exits 0. In the app, try to rename an issue:
   it says "KRNL OS is moving to its new server. Changes are paused until the move is done; you can
   still read everything."

4. Wait one minute after the check passes: a request that started on the old deployment can run for
   up to 60 seconds (`maxDuration` in `hub/vercel.json`).

If the check says `NOT frozen`: the variable is not on the deployment that serves. Check it is set
for Production, deploy again, and check again. Do not go on while writes can happen: anything
written after the export is lost.

While frozen, people can read but not write. Signing in, opening a published form and an agent's
reads still work: they only count calls, in tables no export carries (`KEEPS_WRITING` in
`hub/server/freeze.ts`). A form cannot be submitted, and an agent's session is not marked seen. A
device used for the first time cannot sign its agent in. GitHub webhook deliveries fail; GitHub keeps
them and they can be delivered again after the move (step 2.6). The five-minute job runner answers
503, which only shows in Vercel's cron log.

### 2.2 Export, import, verify

```sh
krnl/tools/cutover/cutover.sh export
krnl/tools/cutover/cutover.sh import
krnl/tools/cutover/cutover.sh verify
```

The script passes `--hosted-move` to both the workspace exporter and `krnl-import`. Use only the
file you just made on the trusted machine. It is marked `hostedMove: true` and private to its
owner (0600). It holds key hashes, four-character hints and form link hashes. The plain keys,
form tokens and run credentials stay behind. The importer refuses a marked file without the flag
and an ordinary file with it. A desktop move cannot opt in. The inbox step is unchanged.

Use a fresh database for each hosted move. The exporter records each key's kind from the
original scope. Device and workspace keys can have the same label and creator. The importer
refuses a missing kind or a scope that disagrees with it.

The exporter checks for pending account deletion without copying the deletion record. It
withholds those members' keys and removes the links from forms they published. Pairing codes
also stay behind. If the core cannot infer the paired device name from the first ten remaining
agents on a key, the key stays aside and the device must pair again.

What each checks, and what to do if it fails:

- **export** reads the workspace and its members' inbox in one read-only transaction, then checks
  the file ends with its footer and that the footer's census leaves nothing unexplained
  (`footer.txt`). If the export stops on a file kept on R2, set the `R2_*` values. If the census
  names rows not reached, stop: the export's map missed a table. Roll back and report it.
- **import** makes a new database under the production key (`krnl.db`) and adds the inbox. It
  refuses the whole file if anything in it does not check out, and says what (`import.txt`). A
  refusal means roll back: the move needs a fix.
- **verify** compares the counts (every row the export read is moved in or kept aside; every
  notice is imported, already there, or skipped for a recipient who is not a member). Check that
  the exported and carried counts match for eligible keys, forms and form links, including disabled links.
  Drafts have no link. The check then serves a copy of the database on this machine. It reads the
  workspace, its members, every project and a sample of issues, messages and pages back against
  the export (`counts.txt`, `spot.txt`). Any difference fails it. Stop and roll back.

Each step keeps its output in `$KRNL_CUTOVER_DIR` and refuses to run again over it. To do one
again, add `--again`: its earlier result, and whatever the later steps made from it, are set aside
in a folder named `aside-<time>-<step>`, not deleted, and the later steps run anew after it. A step
that stopped half way says so the next time and asks for `--again`. Verify cannot run again after
rebind, as rebind changes the database: run `import --again`, then verify and rebind.

### 2.3 Hand the workspace to the owner's sign-in, and back it up

```sh
krnl/tools/cutover/cutover.sh rebind
krnl/tools/cutover/cutover.sh backup
```

- **rebind** gives the owner's rows to `KRNL_CUTOVER_OWNER_SIGN_IN` and lists the sign-ins
  (`sign-ins.txt`): the owner's WorkOS id is there. Other members are matched by their verified
  email when they first sign in. It refuses a sign-in that already belongs to someone else in the
  database: check `KRNL_CUTOVER_OWNER_SIGN_IN` is the owner's WorkOS id (1.4), then run it again. To
  give the workspace to another person, set `KRNL_CUTOVER_OWNER_EMAIL` and run `import --again` and
  the steps after it.
- **backup** starts the database on this machine just long enough to make one encrypted backup in
  production's bucket, then lists the backups (`backups.txt`). The newest key is the one the Fly
  machine restores. If it says a backup failed, the log (`backup-serve.log`) says why, usually the
  `KRNL_S3_*` values; it tries again each minute until you stop it with Ctrl-C.

### 2.4 Start the core on Fly

Run this in the second terminal, the one step 2.1 deployed the legacy app from. It holds
`ATLAS_KIT_SIGNING_KEY` from VaultOS already, and the legacy app's other secrets stay out of the
settings terminal (its `CRON_SECRET` is not the core's). flyctl takes a build secret on its command
line, so run this on the trusted machine only.

```sh
cd <the repository with this page>
export APP=<the D6 app>
fly secrets set -a "$APP" --stage KRNL_RESTORE=1 KRNL_BACKUP_KEY=<the newest key in backups.txt>
fly deploy -c fly.prod.toml -a "$APP" --ha=false \
  --build-arg KRNL_BUILD_COMMIT=$(git rev-parse HEAD) --build-arg KRNL_SIGN_KIT=1 \
  --build-secret ATLAS_KIT_SIGNING_KEY="$ATLAS_KIT_SIGNING_KEY"
fly logs -a "$APP" --no-tail | grep -E 'restored|"listen"'
```

Check: the build log has a line `kit <version>: 17 files signed`. The machine's log says
`restored <that key> onto /data/krnl.db before starting`, then a line of JSON with `"listen"`. `fly machine list -a "$APP"` shows one machine with the
`krnl_os_data` volume.

Then take the one-off settings away (the machine restarts on its own database):

```sh
fly secrets unset -a "$APP" KRNL_RESTORE KRNL_BACKUP_KEY
```

If the build stops at `kit-sign: the signing key does not match the public key atlas-kit.mjs pins`
or `could not read the key file`, the build secret is not `ATLAS_KIT_SIGNING_KEY`: load it again and
deploy again. If the core does not start, `fly logs` says why. `refusing to start: there is no
database` means `KRNL_RESTORE` was not set. Nobody can reach the core yet, so there is no hurry here,
but the legacy app stays frozen meanwhile.

### 2.5 Check it before anyone can reach it

DNS still points at Vercel. Ask the core directly, by its address:

```sh
fly ips list -a "$APP"                                   # the v4 address
krnl/tools/cutover/cutover.sh smoke https://os.krnl.studio <that v4 address>
```

It checks `/healthz` is ready, remote MCP is served at `https://os.krnl.studio/api/mcp`, the
device kit and every file in it verify against the key devices hold, and `/api/health` says the core
takes changes (`readOnly` false) and keeps files in the object store (`blobs` s3). Then the deep
health check, which should list no problems:

```sh
curl -s --resolve os.krnl.studio:443:<that v4 address> -H @"$KRNL_CUTOVER_DIR/cron.header" \
  'https://os.krnl.studio/api/health?deep=1'
```

If smoke fails on MCP, `ATLAS_PUBLIC_URL` is wrong. If it fails on the kit, the image was built
without `KRNL_SIGN_KIT=1`: deploy again as 2.4 says. If it says the core is not ready to take
changes, `readOnly` true means it was fenced (`/api/admin/fence` with `{"readOnly":false}` lifts it)
and `blobs` sqlite means the `KRNL_S3_*` secrets are missing (1.3). If the deep check lists a
problem, it names the variable: set it, deploy, check again.

### 2.6 Move DNS

In Cloudflare, point `os.krnl.studio`, `www.os.krnl.studio` and `atlas.krnl.studio` at the
addresses `fly ips list` gives (an A record for the v4 address and an AAAA record for the v6
address, DNS only, not proxied). Then:

```sh
dig +short os.krnl.studio            # Fly's addresses, after up to a minute
krnl/tools/cutover/cutover.sh smoke https://os.krnl.studio
curl -sI https://www.os.krnl.studio/ | grep -i location      # https://os.krnl.studio/
```

Then check as a person would:

1. Sign in as the owner. The WorkOS page, then "Before you go on" (agree to the Terms again), then the
   workspace, with its projects, pages and chat.
2. Sign in as one other member, in a private window. They see the workspace.
3. Check that a computer paired before the move checks in with its existing key. Have an agent
   read a project with its existing workspace API key.
4. Add the MCP connector in Claude (`https://os.krnl.studio/api/mcp`). It connects and lists issues.
5. In the GitHub App's settings (Advanced, Recent deliveries), deliver again the ones that failed
   during the freeze. They succeed.
6. Open a form link shared before the move. Submit it and check the response appears in the database.
7. Within the hour, `fly logs -a "$APP"` shows a `[backup] BackupInfo` line.

If sign-in fails for everyone, check the WorkOS redirect URI (1.4). If it fails for one person,
they are not in the WorkOS organisation, or their email there is not the one in KRNL OS. For any
other failure here that you cannot fix in a few minutes, [roll back](#rolling-back).

### 2.7 Tell people, and leave the legacy app frozen

Send the message (1.7): the move is done, and what each person has to redo. Then:

- Leave the legacy app deployed and frozen. Do not unset `ATLAS_WRITE_FREEZE`: the legacy app is
  only a way back now, and a write there would be lost.
- Turn off the Vercel cron (`/api/jobs`) in the Vercel dashboard.
- Keep the Vercel domains attached to the project until the waiting period ends: a rollback needs
  them.

## Rolling back

### Before DNS moved (any step up to 2.5)

Nobody has used the core, so nothing is lost. Unfreeze the legacy app:

1. In the Vercel dashboard, promote the unfrozen deployment from step 1.2 (Instant Rollback). A
   deployment keeps the variables it was made with, so it serves unfrozen at once. Then remove the
   variable, so no later deploy freezes again. If Instant Rollback is not possible, remove the
   variable and deploy again:

   ```sh
   cd ../krnl-os-freeze/hub
   vercel env rm ATLAS_WRITE_FREEZE production
   # Only without Instant Rollback:
   vault inject Atlas .env.deploy --format shell && . ./.env.deploy && rm .env.deploy
   npm run deploy
   ```

2. Check: `krnl/tools/cutover/cutover.sh unfrozen https://os.krnl.studio` exits 0, and an issue can
   be renamed in the app. If it says `core answering`, the address reaches the core, not the
   legacy app: check DNS.
3. If you turned off the Vercel cron (`/api/jobs`, step 2.7), turn it on again in the Vercel
   dashboard. Scheduled work (reminders, cleanups) waits until it runs.
4. Stop the core so it holds nothing anyone could reach later: `fly scale count 0 -a "$APP"`.
5. Tell people the move is off and KRNL OS works as before. Nobody has to redo anything.
6. To try again another evening, see [Trying again](#trying-again).

### After DNS moved

People may have written on the core since the move. Those writes cannot go back to the legacy app:
there is no tool for that direction. Decide quickly, and note the time.

1. Fence the core, so nothing more is written there:

   ```sh
   curl -fsS -X POST -H @"$KRNL_CUTOVER_DIR/admin.header" -H 'content-type: application/json' \
     -d '{"readOnly":true}' https://os.krnl.studio/api/admin/fence
   ```

2. Put back the DNS records you wrote down in 1.5. Check with `dig +short os.krnl.studio`.
3. Unfreeze the legacy app as above (steps 1 to 3 there), and check with `cutover.sh unfrozen` once
   `dig` gives Vercel's addresses again.
4. Keep the core's database: its hourly backups in R2 hold what was written after the move. Do not
   delete the app or the volume.
5. Tell people that KRNL OS is back on the old server. Repeat any changes made since the move,
   including new pairings, key revocations, link changes and MCP connections. The old server
   still has the keys and form links it had at the freeze.

## Trying again

A move rolled back is tried again on another evening from the start of section 2, with fresh data:
everything written on the legacy app since the first try has to move too.

- Use a new work folder: set `KRNL_CUTOVER_DIR` to another path (and make the two header files in it
  again, 1.6). Keep the old one until the new move is done; then delete it.
- If the core never served anyone (rolled back before DNS moved), delete its volume and make a new
  one with the same name, so the restore starts from nothing:

  ```sh
  fly scale count 0 -a "$APP"
  fly volumes list -a "$APP"                 # the krnl_os_data volume's id
  fly volumes destroy <that id> -a "$APP"
  fly volumes create krnl_os_data -a "$APP" --region sin --size 3
  ```

  If it did serve people (rolled back after DNS moved), keep that volume and its backups: they hold
  what was written there. Make a new app instead (1.3, with the same secrets), and decide later what
  to do with the old one.
- The new backup (2.3) is newer than any the first try made, and step 2.4 names it by its key, so
  the restore takes the right one. Two log lines mean it did not:
  - `has data already, so nothing was restored`: the volume still holds the first try's database,
    and the core serves that. Stop it (`fly scale count 0`), make the volume new as above, and deploy
    again.
  - `no backup could be restored`: `KRNL_BACKUP_KEY` does not name a backup under `KRNL_S3_PREFIX`.
    Copy the key from the new `backups.txt` exactly, stage it again, and deploy again.
- The freeze build is still deployed and unfrozen, so step 1.2 is not needed again.

## After the waiting period

Once the core has run for a week with no rollback (work packages 18 and 20 of the readiness study):
delete the legacy app's database and Vercel project, the Vercel domains, `ATLAS_WRITE_FREEZE` and
the other `ATLAS_*` secrets nothing reads, the freeze worktree, and `$KRNL_CUTOVER_DIR` (it holds
the whole workspace, unencrypted in the export files). Point `uptime.yml` at `/healthz` and retire
`backup.yml`. Run the [restore drill](fly.md#restore-drill) on the production bucket.

## Rehearsing it

`krnl/tools/cutover/rehearse.sh OUT_DIR` runs everything above that does not need an account, on
one machine:

1. The verify skill's legacy app on the local test Postgres, seeded with something of everything,
   restarted frozen (`rehearse-legacy.mjs`), and checked through `/api/health`, the API and a
   browser (`frozen-journey.mjs`, at 1440 wide in light and dark and at 390).
2. `cutover.sh` export, import, verify and rebind (to a token sign-in standing in for WorkOS), and
   backup when `KRNL_BLOB_BACKEND=s3` and `KRNL_S3_*` name an object store such as a local MinIO.
3. The moved database served as production serves it, with the kit signed as the image signs it
   (`kit-sign.mjs`, with a key made for the run). After `cutover.sh smoke`, the original device and
   workspace keys check in, a revoked key fails and a submission through the original form link
   turns up in the database. A browser opens the workspace as its owner (`rehearse-core.mjs`).
4. The rollback: the core fenced and refusing a write, the legacy app unfrozen, and a write that
   goes through again.

What it cannot rehearse: WorkOS sign-in, Fly, DNS, Vercel's deploys, and production's size. The
drill app with production's data covers the size and the restore (owner, work package 16).
