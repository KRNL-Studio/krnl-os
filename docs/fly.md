# KRNL OS on Fly.io

The hosted pilot at `next.os.krnl.studio` is `krnl-serve` on Fly.io: one machine in `sin` (Singapore; Fly no longer offers Mumbai), its
database on a Fly volume, stored files and encrypted backups in Cloudflare R2. The legacy
Vercel app at `os.krnl.studio` keeps running until the cutover.

The cutover itself, production's config (`fly.prod.toml`) and its secrets are in
[docs/cutover.md](cutover.md).

What is in the repository:

- `fly.toml` at the root: the app, the volume mount, the health check, and every setting that is
  not a secret.
- `krnl/Dockerfile.serve`: the image. It builds the core and the UI it serves (`/srv/ui`), and
  runs the core as the `krnl` user (uid 10001), never root. Fly mounts its volumes owned by root,
  so the entrypoint gives `/data` to `krnl` before it drops to that user.

`fly.cloud.toml` and `krnl/Dockerfile.cloud` are not this. They are the KRNL Cloud control plane,
a separate app ([docs/cloud-deploy.md](cloud-deploy.md)).

The pilot is deployed as `krnl-os-next` in the `krnl-studio` Fly org. The first-deploy steps below
describe how to set up another instance from scratch.

## How it is set up

| What | Where | Why |
|---|---|---|
| One machine, `sin` | `fly.toml` | The database is one SQLite file. It has one writer, on one volume |
| Volume `krnl_data` on `/data` | `[mounts]` | Holds `/data/krnl.db` |
| `auto_stop_machines = "off"` | `[http_service]` | The machine holds realtime sockets. It never stops for being idle |
| Health check `GET /healthz` | `[[http_service.checks]]` | 200 once the database is open, 503 while stopping. It answers whatever the Host header says, because Fly checks by the machine's own address |
| Concurrency `requests`, hard limit 1500 | `[http_service.concurrency]` | Below the core's own cap of 2048 realtime sockets |
| `force_https` | `[http_service]` | Fly terminates TLS. The core sees plain HTTP from Fly's proxy only |
| `kill_timeout = 45` | top level | Covers `KRNL_SHUTDOWN_GRACE_SECS` (20) and the final WAL checkpoint |

### Callers' addresses

The core limits sign-ins, rpc and realtime sockets per caller address (64 sockets per address). On
Fly every request arrives from Fly's proxy, so without help every caller would share one address
and one share of those limits. `fly.toml` sets:

```
KRNL_LISTEN = "0.0.0.0:8080"
KRNL_TRUST_PROXY = "1"
KRNL_TRUST_PROXY_HEADER = "fly-client-ip"
KRNL_TRUSTED_PROXIES = "0.0.0.0/0"
```

Why these values:

- Fly's proxy sets `Fly-Client-IP` to the address it accepted the connection from, and overwrites
  any value the caller sent ([request headers](https://fly.io/docs/networking/request-headers/)).
  The last `X-Forwarded-For` entry on Fly is the app's own address, not the caller's, so the
  default (`x-forwarded-for`) would be wrong here.
- Fly does not publish the proxy's source addresses as a stable range, and says they can change. It
  does say the proxy reaches a machine over IPv4 only, and other machines in the org reach it over
  IPv6 only (Fly staff, [community thread](https://community.fly.io/t/28891)). So the core listens on
  IPv4 only and takes any IPv4 peer as the proxy. A machine elsewhere in the org cannot reach the
  port, so it cannot send a `Fly-Client-IP` of its own.
- Do not change `KRNL_LISTEN` to `[::]` with these settings. Then another machine in the org
  could reach the port and name any address it liked.

A header from a peer outside `KRNL_TRUSTED_PROXIES` is ignored. Behind Caddy on the same machine,
`KRNL_TRUST_PROXY=1` alone still means what it always did: loopback peers, `X-Forwarded-For`.

### A new volume does not make a new workspace

A hosted core (`KRNL_AUTH_MODE` token or workos) refuses to start when `/data/krnl.db` is missing.
A machine that comes up on a fresh or unmounted volume therefore stops with an error saying so. It
does not serve a blank workspace, and it does not back that blank workspace up over the real ones.
Two one-off settings let it start:

- `KRNL_INIT=1`: this is a new workspace. The core makes an empty database. A
  provisioned KRNL Cloud core also records its `KRNL_CLOUD_WORKSPACE_ID`. First
  init can be retried on the same volume if the database still has no user data.
- `KRNL_RESTORE=1`: this start is a restore. The core restores the newest verified backup in R2 (or
  the one `KRNL_BACKUP_KEY` names) onto the volume, then starts. With a database already there, it
  starts from that database. A hosted restore checks the binding before installing the backup.

Every hosted start of a bound database requires the same `KRNL_CLOUD_WORKSPACE_ID`.
If the setting is missing or different, the core refuses to start. Leave it unset
for legacy, unbound cores such as `krnl-os-next`. `KRNL_S3_PREFIX` selects where
files and backups are stored.

Set `KRNL_INIT` or `KRNL_RESTORE` for the one deploy that needs it, then unset it. Left set,
`KRNL_INIT` would let an unmounted volume start empty again. Left set, `KRNL_RESTORE` would
quietly bring back an older copy on a wrong volume.

## Secrets

Set with `fly secrets set NAME=value` (values from VaultOS, project `Atlas`). Never in `fly.toml`,
never in a commit, never pasted into an issue.

One value is not a secret of the app but of its build: os.krnl.studio's image signs the device kit
with `ATLAS_KIT_SIGNING_KEY` as a build secret (`krnl/Dockerfile.serve`, [docs/cutover.md](cutover.md)).
No other image is given it.

| Name | What |
|---|---|
| `KRNL_DB_KEY_HEX` | The database key, 64 hex digits. Hosted backups need this key to restore. Keep it in VaultOS before making the first backup |
| `KRNL_AUTH_TOKENS` | With `KRNL_AUTH_MODE=token` (the image's default): the JSON list of sign-in tokens |
| `KRNL_AUTH_MODE`, `KRNL_WORKOS_JWKS_URL`, `KRNL_WORKOS_ISSUER`, `KRNL_WORKOS_ORG_ID` | With WorkOS sign-in instead of tokens (see `krnl/Dockerfile.serve`) |
| `KRNL_ADMIN_TOKEN` | Opens `/api/admin/fence` and the private KRNL Cloud provisioning routes. On a token core it also makes device invites (`krnl-serve invite create`), and the core may then start with no `KRNL_AUTH_TOKENS` at all |
| `KRNL_CLOUD_WORKSPACE_ID` | Set by the worker on provisioned cores. A canonical lowercase hyphenated UUID |
| `KRNL_S3_ENDPOINT` | `https://<account id>.r2.cloudflarestorage.com` |
| `KRNL_S3_BUCKET` | The R2 bucket for this core's files and backups |
| `KRNL_S3_PREFIX` | This workspace's own prefix in it, e.g. `workspaces/<id>` |
| `KRNL_S3_ACCESS_KEY_ID`, `KRNL_S3_SECRET_ACCESS_KEY` | An R2 API token with Object Read & Write on that bucket only |
| `KRNL_S3_LEGACY_BUCKET` | Only when moving in files the legacy app stored in R2: the same bucket name as `KRNL_S3_BUCKET` |

## First deploy

From the repository's root, with `flyctl` signed in to the KRNL org.

1. Create the app (the name in `fly.toml` is a placeholder; change it there first):

   ```sh
   fly apps create <app>
   ```

2. Create the volume, in `sin`, once:

   ```sh
   fly volumes create krnl_data --region sin --size 3
   ```

   Fly snapshots volumes daily and keeps them for 5 days by default. That is a second line of
   defence, not the backup: the R2 backups below are.

3. Create the R2 bucket and an API token for it (Cloudflare dashboard). Put every secret above in
   VaultOS, then set them on the app:

   ```sh
   fly secrets set --stage KRNL_DB_KEY_HEX=... KRNL_AUTH_TOKENS=... KRNL_ADMIN_TOKEN=... \
     KRNL_S3_ENDPOINT=... KRNL_S3_BUCKET=... KRNL_S3_PREFIX=... \
     KRNL_S3_ACCESS_KEY_ID=... KRNL_S3_SECRET_ACCESS_KEY=...
   ```

   Type the values in at a prompt or load them from VaultOS. Do not leave them in shell history.

4. Pick how the workspace begins:

   - **New and empty:** `fly secrets set --stage KRNL_INIT=1`
   - **Moved in from the legacy app:** see [Moving the legacy workspace in](#moving-the-legacy-workspace-in),
     then `fly secrets set --stage KRNL_RESTORE=1`

5. Deploy one machine:

   ```sh
   fly deploy --ha=false --build-arg KRNL_BUILD_COMMIT=$(git rev-parse HEAD)
   ```

6. Check it:

   ```sh
   fly status
   fly logs   # "listening", and for a restore "restored <key> onto /data/krnl.db"
   curl -s https://<app>.fly.dev/healthz
   ```

   `/healthz` answers `{"ok":true,"ready":true,...}`. Sign in at `https://next.os.krnl.studio/signin`
   once DNS below is in place (the core answers only `next.os.krnl.studio` for anything but
   `/healthz`, so `<app>.fly.dev/signin` answers `Wrong host`).

7. Unset the one-off setting. This restarts the machine, now on a volume with data:

   ```sh
   fly secrets unset KRNL_INIT     # or KRNL_RESTORE
   ```

8. The domain: `fly certs add next.os.krnl.studio`, then the DNS records it prints (Cloudflare,
   DNS only, not proxied). Then `curl -s https://next.os.krnl.studio/healthz`.

### Moving the legacy workspace in

The legacy app's workspace comes over as an export file (`krnl/tools/export/export.mts`, read only).
`krnl-import` turns it into a database, and the first backup of that database in R2 is what the
Fly machine restores. So the move uses the same restore path the drill below checks. On a trusted
machine, with the production secrets loaded from VaultOS into the environment:

```sh
mkdir -p -m 0700 /secure/move
export KRNL_BLOB_BACKEND=s3   # step 4 and `backup list` both need it
# 1. Export from the legacy Postgres (read only; see export.mts for the flags).
cd hub && KRNL_EXPORT_DATABASE_URL=... node --import tsx ../krnl/tools/export/export.mts \
  --workspace <id> --out /secure/move.jsonl.gz --remote
# 2. Into a database under the production key.
cd ../krnl && cargo build --release -p krnl-import -p krnl-api --bin krnl-import --bin krnl-serve --locked
./target/release/krnl-import --db /secure/move/krnl.db --key-hex "$KRNL_DB_KEY_HEX" --as <owner email> \
  /secure/move.jsonl.gz
# 3. Hand the owner's rows to the hosted sign-in (token id, or workos user id).
./target/release/krnl-serve auth rebind-owner --db /secure/move/krnl.db --key-hex "$KRNL_DB_KEY_HEX" \
  --from auto --to 'token|<id>'
# 4. One backup to R2 (the first comes after one interval), then Ctrl-C.
KRNL_AUTH_MODE=token KRNL_BACKUP_INTERVAL_SECS=60 \
  ./target/release/krnl-serve serve --db /secure/move/krnl.db --listen 127.0.0.1:0
#    wait for "[backup] BackupInfo { ... }" in the log
./target/release/krnl-serve backup list   # the new backup's key, newest first
```

Step 4 also moves the stored files' bytes into R2 under `KRNL_S3_PREFIX`. Then go on with step 4
of the first deploy (`KRNL_RESTORE=1`). Delete `/secure/move*` once the Fly machine is checked.

### Adding a second WorkOS sign-in

Check in the pilot's WorkOS environment that both user IDs belong to the same person and can
sign in to the configured organisation. Use the email on their current KRNL OS account to
select the member. Stop `krnl-serve` while the Fly volume stays mounted. Both commands below
take the same exclusive database lock as the server and refuse while it is open. Run them
with `KRNL_DB_KEY_HEX` in the environment as usual.

```sh
krnl-serve auth rebind --db /data/krnl.db --email '<current account email>' \
  --to 'workos|<second WorkOS user ID>' --also
krnl-serve auth sign-ins --db /data/krnl.db
```

Check that both WorkOS IDs list the same `userId`, then restart the server. The command keeps
the existing sign-in and refuses if the email is missing or ambiguous, the person has no active
membership, or the new ID already belongs to anyone here. Both sign-ins use the same workspace
roles and lose access to a workspace when the member is removed.

## Backups to R2

With `KRNL_BLOB_BACKEND=s3` and `KRNL_BACKUP_INTERVAL_SECS=3600`, the core checks for changes every
hour. It makes a backup if data has changed, on the first tick after a restart, or when the last
verified backup is at least 24 hours old. Backups and snapshot exports wait for the current
history backfill chunk to finish. Backfill yields while either takes its local copy. A backup
checks integrity and captures the attachment inventory in one SQLite read transaction, then
streams its pages through zstd and AES-256-GCM. It checks remote attachments after releasing
the reader and the copy lock. The private temporary file contains the compressed ciphertext.
The core uploads it as
`<KRNL_S3_PREFIX>/backups/<timestamp>-<random>.krnl-db.zenc`
and reads it back to check the size and SHA-256 before writing the `.ok` marker.

The KRNL Cloud worker uses two routes on the private Flycast address of cores configured with
`KRNL_CLOUD_WORKSPACE_ID`. Both require
`Host: provisioning.krnl.internal` and the workspace's `KRNL_ADMIN_TOKEN` as a bearer token.
The public tenant gateway blocks these routes.

- `GET /api/admin/workspace-identity` returns the database's `workspaceId`.
- `POST /api/admin/first-verified-backup` runs one hosted backup with the same readback
  checks and also decrypts and verifies the backup with the database key. It returns
  `reference` (the object key) and `createdAt` (Unix seconds). The receipt survives a
  restart with the same database key, bucket and prefix. Overlapping calls share the result.
  Changing any of those settings requires a new verified backup. The object follows the
  usual backup retention policy. A failed backup returns an error.

Legacy `.krnl-db` backups remain eligible for restore. Pruning waits for 24 checked recovery
points with `recoveryChecks: 1` (`KRNL_BACKUP_RETAIN`) before deleting earlier backups.
A file deleted in the app keeps its object in R2 for as long
as a kept backup still names it. Keep the original bucket and workspace prefix for a v2
restore. The backup authenticates its object key, including that prefix. See the
[hosted database backup format](backup-protocol.md#5-hosted-database-backups).

R2 needs nothing special. The client signs with SigV4 for region `auto`, addresses the bucket path
style (`https://<account>.r2.cloudflarestorage.com/<bucket>/<key>`), signs each payload's SHA-256,
uploads large files in equal 16 MiB parts, and lists with ListObjectsV2. R2 takes all of these. It
sends no `x-amz-checksum-*` headers, which some R2 setups refuse
(`storage_s3/tests.rs`, `the_object_store_is_configured_only_by_its_settings`).

To see the backups, on a trusted machine with the `KRNL_S3_*` values from VaultOS in the
environment and `KRNL_BLOB_BACKEND=s3`:

```sh
krnl-serve backup list   # verified backups' keys, newest first
```

`fly logs` shows a `[backup] BackupInfo {...}` line for each completed backup. For v2,
`bytes` is the upload size and `database_bytes` is the uncompressed SQLite image size. A skipped tick logs
`[backup] skipped an unchanged database` at debug level. A failed backup logs
`[backup] the backup failed` and is tried again on the next tick.

### Rolling back the image after v2 backups exist

An image older than PR #456 counts marked `.krnl-db.zenc` objects towards retention, even
though it cannot restore them. Its next scheduled backup can prune the last restorable v1 copies.

1. Disable scheduled backups before starting the old image. Set `KRNL_BACKUP_INTERVAL_SECS=0`
   and remove any `--backup-interval-secs` override. Keep both backup formats in the original bucket
   and prefix.
2. If the volume needs recovery, use a v2-capable image with backups disabled and read-only R2
   credentials to restore and verify a fresh volume. Clear `KRNL_RESTORE` and `KRNL_BACKUP_KEY` before
   switching images.
3. Re-enable the backup schedule once the v2-capable image is back in service.

## Reclaim space from the old sync log

Hosted `krnl-serve` can save deletion, import and template records separately. New hosted
workspaces start in compact mode. Existing unclassified workspaces keep their full v1 log.
Desktop and local serving keep recording. A hosted open refuses a known sync profile or peer
database. Older v1 profiles can keep a peer database elsewhere without leaving a marker.

**Existing Fly pilot workspace.** Stop every release of the core and wait for standalone snapshot
exports to finish. Verify that the workspace has always had a single writer and has never had a
sync profile, including one with its peer database in another directory. Run this once with the
workspace's usual key. The command records the confirmation. Then start hosted serving normally.

```sh
krnl-serve maintenance confirm-single-writer --db /data/krnl.db
```

Hosted serving, including startup with `--restore`, takes requests while backfill runs and logs
`legacy history backfill complete` when it finishes. A restored backup made before confirmation
keeps its full log until confirmed.

To prune, stop every release of the core again and wait for any standalone snapshot export.
Prune requires a confirmed workspace that has run in hosted compact mode. Any local open after
confirmation permanently disables prune. The next hosted open then keeps recording.
Prune also refuses when the retained journal ends below its saved backfill cursor.
It completes any pending backfill before deleting the old operations.
If interrupted, rerun the command to continue from the last committed batch.

```sh
krnl-serve maintenance prune-ops --db /data/krnl.db --confirm-single-writer
```

Prune frees pages inside the database. V2 backups preserve its page layout, so run vacuum
while the core remains stopped to shrink the database file and future backups. Vacuum estimates
the output as the number of occupied SQLite pages times the page size, and adds 64 MiB for
working space. It reserves space for a full rollback copy only if the filesystem cannot hard-link
the old database. Vacuum rechecks free space and verifies the encrypted copy's integrity
before installing it. It reports the file size before and after.

```sh
krnl-serve maintenance vacuum --db /data/krnl.db
```

Maintenance commands refuse open or fenced workspaces and files with multiple hard links. Vacuum
works on a stopped local workspace too. If vacuum is interrupted, rerun vacuum with the usual
key. It resolves its own `.importing` marker and cleans up the private staging directory. Keep
the workspace stopped while an import or restore marker is present and follow its rollback
instructions. Ordinary opens, including desktop and JSONL import, refuse the database while
the marker remains. If the installed candidate is empty and vacuum still refuses, keep the
core stopped. The marker names the retained rollback file. Preserve both for manual recovery.

## Restore drill

Do this once before the cutover, then every month. It restores the newest backup onto a fresh
volume, on a separate app, and checks the workspace is whole.

The drill app must never write to production's bucket prefix. Its database is older than
production's, so its file offloader would take production's newer objects for ones nobody names.
So it gets its own R2 API token with **Object Read only** on the bucket, and backups off. A restore
only reads. Anything else the drill core tries in the bucket is refused and logged.

1. Check `fly status --app krnl-os-next` and `fly apps list`. Use a dedicated drill app and confirm
   the drill name is free before creating it. For the pilot's small database, use a 1 GB volume
   with scheduled snapshots turned off:

   ```sh
   fly apps create krnl-os-drill --org krnl-studio
   fly volumes create krnl_data --app krnl-os-drill --region sin --size 1 --scheduled-snapshots=false
   ```

   For a larger backup, size the volume using its `.ok` marker. Allow twice `databaseBytes`
   plus `bytes` and 64 MiB for a v2 restore. For v1, allow twice `bytes` plus 64 MiB.
   A forced restore also reserves room for the existing database and its WAL.
   `--max-import-bytes` bounds both the stored object and the uncompressed image.

2. Copy `fly.toml` to a temporary file, `fly.drill.toml`. In the copy, set `app` to `krnl-os-drill`,
   `KRNL_ALLOWED_HOSTS` to `krnl-os-drill.fly.dev`, `KRNL_PUBLIC_ORIGIN` to
   `https://krnl-os-drill.fly.dev`, `KRNL_BACKUP_INTERVAL_SECS` to `"0"`, and the mount's
   `initial_size` to `"1gb"` (or the volume size you chose). Keep `KRNL_BLOB_BACKEND=s3`.

   In a protected env file, prepare the pilot's `KRNL_DB_KEY_HEX`, `KRNL_AUTH_TOKENS`,
   `KRNL_S3_ENDPOINT`, `KRNL_S3_BUCKET` and `KRNL_S3_PREFIX`. Use the drill's **Object Read only**
   credentials for `KRNL_S3_ACCESS_KEY_ID` and `KRNL_S3_SECRET_ACCESS_KEY`. Include
   `KRNL_ADMIN_TOKEN` if checking the admin fence endpoint. Stage the secrets and the restore flag:

   ```sh
   fly secrets import --app krnl-os-drill --stage < /secure/drill.env
   fly secrets set --app krnl-os-drill --stage KRNL_RESTORE=1
   ```

   If production sets `KRNL_S3_LEGACY_BUCKET` (files moved in from the legacy app), set it here too,
   or those files will not open.

3. Deploy it from the repository root with the drill config. To exercise the exact pilot build,
   run `fly image show --app krnl-os-next` and add
   `--image registry.fly.io/krnl-os-next@<digest>` to the deploy command.

   ```sh
   fly deploy --app krnl-os-drill --config fly.drill.toml --ha=false
   ```

4. Check:

   - `fly volumes list --app krnl-os-drill` shows the new volume attached to the drill machine.
   - `fly logs --app krnl-os-drill --no-tail` says `restored <prefix>/backups/... onto /data/krnl.db`.
     Record `backup_format` and compare the restored key with the first key from
     `fly ssh console --app krnl-os-drill --command 'krnl-serve backup list'`.
   - `curl -fsS https://krnl-os-drill.fly.dev/healthz` answers `"ready":true`.
   - Sign in at `https://krnl-os-drill.fly.dev/auth/sign-in` with an admin entry from
     `KRNL_AUTH_TOKENS`. API clients can use that entry's token as a bearer token for read-only
     `/api/rpc` queries. `KRNL_ADMIN_TOKEN` is for `/api/admin/fence`. Compare the workspace name,
     members, and page and issue counts with the pilot. Open a known file attachment if one exists.

5. Check that a fresh volume refuses to start without the restore flag. Stage its removal with
   `fly secrets unset --app krnl-os-drill --stage KRNL_RESTORE`, then stop and destroy the drill
   machine so its volume is detached. Destroy that volume, recreate it as in step 1, and rerun
   the drill deploy with `--detach`. Check the new machine's logs for
   `refusing to start: there is no database at /data/krnl.db`.

6. On success or failure, tear down the drill. Stop and destroy its machine if it exists, destroy
   any remaining drill volumes, and run `fly apps destroy krnl-os-drill`. Confirm the drill is gone
   with `fly apps list` and check the pilot again with `fly status --app krnl-os-next`. Remove the
   temporary drill config. Note the date, backup key, and restore and verification timings in the
   ops log.

### Restoring production for real

Fence the workspace first if it is still up (`POST /api/admin/fence {"readOnly":true}`), so
nothing is written after the backup you restore. Then restore onto a fresh volume, as in the drill,
on the production app:

1. `fly volumes create krnl_data_restore_<yyyymmdd> --region sin --size 3`. Give it a new name: with
   two volumes called `krnl_data`, Fly may attach the old one, `--restore` then finds a database and
   restores nothing, and `/healthz` still passes. The old volume stays, for a look later.
2. In `fly.toml`, set `[mounts] source` to that new name.
3. `fly machine destroy <old machine id>` (its volume is kept).
4. `fly secrets set --stage KRNL_RESTORE=1`, and `KRNL_BACKUP_KEY=<key>` for a backup other than
   the newest.
5. `fly deploy --ha=false`. Then check that `fly machine list` shows the new volume's ID attached
   and that `fly logs` says `restored <key> onto /data/krnl.db` with the key you meant. Only then
   `fly secrets unset KRNL_RESTORE KRNL_BACKUP_KEY`, and commit the `fly.toml` change.

Whatever was written after that backup is lost. With hourly backups that is up to an hour.

### The same drill locally

`backup::tests::the_restore_drill_brings_the_newest_backup_back_onto_a_fresh_volume`
(`cargo test -p krnl-api restore_drill`) runs these steps in process against the mock S3 in
`storage_s3/tests.rs`: two v2 backups, a fresh volume refused, the newest backup restored,
and a second start with the restored data. The `legacy_backups_still_restore` test uses the
original v1 marker and a SQLCipher copy. Both use the in-process object store.
No MinIO or Docker was available where this was written. A drill against MinIO, with the image, is
left for the self-hosted Linux CI.
