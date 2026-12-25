# KRNL OS on Fly.io

Production at `os.krnl.studio` runs `krnl-serve` on Fly.io with `fly.prod.toml`.
The database lives on a Fly volume. Files and encrypted backups live in Cloudflare R2.
The examples for `next.os.krnl.studio` use the separate pilot configuration.

What is in the repository:

- `fly.prod.toml` for production and `fly.toml` for a pilot: the app, the volume mount, the health check, and every setting that is
  not a secret.
- `krnl/Dockerfile.serve`: the image. It builds the core and the UI it serves (`/srv/ui`), and
  runs the core as the `krnl` user (uid 10001), never root. Fly mounts its volumes owned by root,
  so the entrypoint gives `/data` to `krnl` before it drops to that user.

`fly.cloud.toml` and `krnl/Dockerfile.cloud` are not this. They are the KRNL Cloud control plane,
a separate app ([docs/cloud-deploy.md](cloud-deploy.md)).

Production uses the former pilot app `krnl-os-next` in the `krnl-studio` Fly org.
Always pass `--config fly.prod.toml -a krnl-os-next` for production. The name in
`fly.prod.toml` is a placeholder. The pilot file may still name the live app.
Use a separate app and volume for the examples below.

## How it is set up

| What | Where | Why |
|---|---|---|
| One machine, `sin` | `fly.prod.toml` and `fly.toml` | The database is one SQLite file. It has one writer, on one volume |
| One volume on `/data` | `[mounts]` | Holds `/data/krnl.db` |
| `auto_stop_machines = "off"` | `[http_service]` | The machine holds realtime sockets. It never stops for being idle |
| Health check `GET /healthz` | `[[http_service.checks]]` | 200 once the database is open, 503 while stopping. It answers whatever the Host header says, because Fly checks by the machine's own address |
| Concurrency `requests`, hard limit 1500 | `[http_service.concurrency]` | Below the core's own cap of 2048 realtime sockets |
| `force_https` | `[http_service]` | Fly terminates TLS. The core sees plain HTTP from Fly's proxy only |
| `kill_timeout = 45` | top level | Covers `KRNL_SHUTDOWN_GRACE_SECS` (20) and the final WAL checkpoint |

### Callers' addresses

The core limits sign-ins, rpc and realtime sockets per caller address (64 sockets per address).
A signed-in person's sockets count for the person instead, up to 64 each, and past that for the address. On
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
with `ATLAS_KIT_SIGNING_KEY` as a build secret (`krnl/Dockerfile.serve`).
No other image is given it.

| Name | What |
|---|---|
| `KRNL_DB_KEY_HEX` | The database key, 64 hex digits. Hosted backups need this key to restore. Keep it in VaultOS before making the first backup |
| `KRNL_AUTH_TOKENS` | With `KRNL_AUTH_MODE=token` (the image's default): the JSON list of sign-in tokens |
| `KRNL_WORKOS_CLIENT_ID`, `KRNL_WORKOS_API_KEY` | WorkOS client ID and server API key for browser sign-in |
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

1. Use a fresh checkout and set a new app name in its `fly.toml`.
   Check that it no longer names the production app before continuing.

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
   - **Existing backup**. Check the database key and backup prefix first.
     Set `fly secrets set --stage KRNL_RESTORE=1` to restore onto the empty volume.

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

With `KRNL_BLOB_BACKEND=s3` and `KRNL_BACKUP_INTERVAL_SECS=3600`, the core looks every hour whether a
whole backup is due. The first look after a restart makes one. After that the last one stands while
the changes sent since (below) are enough. They are not once it is more than five and a half hours
old, or after 600 changes, or when together they are more than half its size, or when none got
through for 15 minutes. Then the next look makes another. So a workspace that is written to all day
gets four or five a day, not 24. If nothing was written, or only when a connected device last
called, a backup stands for up to a day. A core that sends no changes makes one every hour in which
something was written. Only the hourly look waits like this. The backup for a sleep, a suspension,
an upgrade, a restore or a move holds everything.

Backups and snapshot exports wait for the current history backfill chunk to finish. Backfill yields
while either takes its local copy. A backup checks integrity and captures the attachment inventory
in one SQLite read transaction, then streams its pages through zstd and AES-256-GCM. It checks
remote attachments after releasing the reader and the copy lock. The private temporary file contains
the compressed ciphertext.
The core uploads it as
`<KRNL_S3_PREFIX>/backups/<timestamp>-<random>.krnl-db.zenc`
and reads it back to check the size and SHA-256 before writing the `.ok` marker.

Between two of these, the core sends what changed every 30 seconds, as long as something did. It
notes which pages of the database file each write changed, and sends those pages in one encrypted
object under `<KRNL_S3_PREFIX>/changes/<name of the backup>/`. A restore of the newest backup puts
them on top, so a lost disk takes about the last half minute with it instead of up to an hour. The
three newest backups keep their changes. A core sends none until it has made a whole backup, which
it does about two minutes after a start. Set `KRNL_CHANGES_INTERVAL_SECS` to another number of
seconds (5 or more), or to `0` for whole backups alone. At 30 seconds it is at most about 86,000
uploads a month for a workspace that is written to all day and night.

A backup you choose by name is restored as it was. Add `--with-changes` (or `KRNL_BACKUP_CHANGES=1`)
to put what changed after it on top. You can also give the object key of some changes. That restores
the backup under them and every change up to them, or fails if one of those is missing.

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
`[backup] the last copy is enough` at debug level. A failed backup logs
`[backup] the backup failed` and is tried again on the next tick.

### Rolling back the image after v2 backups exist

An image from before 0.1.0 counts marked `.krnl-db.zenc` objects towards retention, even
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

Do this every month. It restores the newest backup onto a fresh
volume, on a separate app, and checks the workspace is whole.

The drill app must never write to production's bucket prefix. Its database is older than
production's, so its file offloader would take production's newer objects for ones nobody names.
So it gets its own R2 API token with **Object Read only** on the bucket, and backups off. A restore
only reads. Anything else the drill core tries in the bucket is refused and logged.

1. Check `fly status --app <pilot-app>` and `fly apps list`. Use a dedicated drill app and confirm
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
   run `fly image show --app <pilot-app>` and add
   `--image registry.fly.io/<pilot-app>@<digest>` to the deploy command.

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
   with `fly apps list` and check the pilot again with `fly status --app <pilot-app>`. Remove the
   temporary drill config. Note the date, backup key, and restore and verification timings in the
   ops log.

### Restoring production for real

Work from the repository root. Confirm the backup key, database key and restore
point with the workspace owner. Writes after the restore point will be lost.
Fence a running workspace with `POST /api/admin/fence {"readOnly":true}`.

1. Run `fly machine list --config fly.prod.toml -a krnl-os-next` and record the old
   machine and volume IDs. Run `fly image show --config fly.prod.toml -a krnl-os-next`.
   Confirm the digest against the production release with the signed device kit.
   Stop if you cannot verify it. Substitute the recorded values below.
2. Before stopping production, read the chosen backup's `.ok` marker. For v2,
   allow `2 × databaseBytes + bytes + 64 MiB` of free space. For v1, allow
   `2 × bytes + 64 MiB`. Check that the object and database each fit within
   `--max-import-bytes`. Allow extra space for filesystem overhead and growth.
   Round up to a whole number of GB for `<size-gb>`.
   Run `fly volumes create krnl_data_restore_<yyyymmdd> --region sin --size <size-gb> --config fly.prod.toml -a krnl-os-next`.
   Confirm the new volume has the chosen capacity and record its ID. Stop here
   if it is too small. In `fly.prod.toml`, set the `[mounts]` source to that unique name.
   Reusing the old volume name can start the existing database and pass health
   checks without restoring anything.
3. Stop the old machine with `fly machine stop <old-id> --config fly.prod.toml -a krnl-os-next`.
   Run `fly machine destroy <old-id> --config fly.prod.toml -a krnl-os-next`.
   Keep the old volume.
4. Run `fly secrets set --stage KRNL_RESTORE=1 KRNL_BACKUP_KEY=<key> --config fly.prod.toml -a krnl-os-next`.
   Reuse the exact image with its signed kit. Do not rebuild during a restore.
   Run `fly deploy --config fly.prod.toml -a krnl-os-next --ha=false --image registry.fly.io/krnl-os-next@sha256:<digest>`.
5. Run `fly machine list --config fly.prod.toml -a krnl-os-next` and check the new
   volume ID. Check `fly logs --config fly.prod.toml -a krnl-os-next` for
   `restored <key> onto /data/krnl.db` with the chosen backup key. Verify the
   workspace and files. Only then run
   `fly secrets unset KRNL_RESTORE KRNL_BACKUP_KEY --config fly.prod.toml -a krnl-os-next`.
   Check the restart and commit the new mount in `fly.prod.toml`.

### The same drill locally

`backup::tests::the_restore_drill_brings_the_newest_backup_back_onto_a_fresh_volume`
(`cargo test -p krnl-api restore_drill`) runs these steps in process against the mock S3 in
`storage_s3/tests.rs`: two v2 backups, a fresh volume refused, the newest backup restored,
and a second start with the restored data. The `legacy_backups_still_restore` test uses the
original v1 marker and a SQLCipher copy. Both use the in-process object store.
No MinIO or Docker was available where this was written. A drill against MinIO, with the image, is
left for the self-hosted Linux CI.
