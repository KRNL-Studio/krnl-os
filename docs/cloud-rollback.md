# Rolling back the KRNL Cloud control plane

How to undo a bad control plane deploy. [docs/cloud-deploy.md](cloud-deploy.md) is the deploy.
**None of this has been rehearsed yet.** Run each procedure once on a rehearsal app before relying
on it in production.

Every control plane flyctl command names `--config fly.cloud.toml`. Without it, flyctl acts on the pilot (`fly.toml`).

## First, what still works

- The control plane is one machine. While it is down or held, the dashboard **and every workspace
  host** stop answering, because the gateway is the same process.
- The workspace cores are separate Fly apps. They keep running, keep their data and keep backing up
  to R2 whatever happens to the control plane. A [sleeping trial](cloud.md#trials-that-sleep) stays
  asleep, with everything in its last backup, until the control plane is back.
- Dodo retries webhooks, and the billing worker reconciles subscriptions with Dodo when it runs.
  Billing state recovers from a short outage or an older database by itself. Check
  `billing_review` afterwards.

So prefer the smallest step: roll the image back, or roll forward with a fix. Restore the control
database only when its contents are wrong.

## Pick the procedure

| What went wrong | Do this |
|---|---|
| The new image misbehaves, and no file under `krnl/crates/krnl-cloud/migrations/` changed between the release you roll back to and the one running (`git diff <good commit>..<running commit> --stat -- krnl/crates/krnl-cloud/migrations`). Check the whole range, not only the last commit: the bad deploy may hold several commits, and the last good release may be older than the previous one | [Roll the image back](#roll-the-image-back) |
| A migration landed in that range | Roll forward with a fix. An older build refuses a newer database ("the control database needs a newer build"), so going back means [restoring the database](#restore-the-control-database) from before the deploy too, and losing what was written since |
| A secret or setting is wrong | [Fix the setting](#fix-a-setting) |
| Billing misbehaves | [Turn billing off](#turn-billing-and-provisioning-off) |
| The control database is damaged or wrong | [Restore the control database](#restore-the-control-database) |
| A workspace has lost its disk or host | [Bring it back onto a new disk](#bring-a-workspace-back-onto-a-new-disk) |
| A workspace needs a different core image | [Change the core image](#the-core-image-for-new-workspaces) |

After any of them: run `node krnl/tools/cloud-smoke.mjs --commit <the commit now running>`, check
`krnl-cloud ops-status` and the ops alerts, and note what happened in the ops log.

## Roll the image back

```sh
fly releases --config fly.cloud.toml --image
fly deploy --config fly.cloud.toml --ha=false --image registry.fly.io/<app>@sha256:<previous digest>
```

Pick the last release that was good. The rolling deploy stops the machine, starts the old image on
the same volume and waits for `/healthz`. Then run the smoke check with that release's commit.

A control plane from before 24 December 2026 expects every workspace's disk to be exactly 3 GB. Fly makes
a disk larger when it fills up. If one has grown (`fly volumes list -a <workspace app>`), that control plane
asks for a review instead of waking, changing or removing the workspace. Nothing in it is lost, and it works
again once the newer control plane is back.

## Fix a setting

```sh
fly secrets set --config fly.cloud.toml --stage NAME=<value from VaultOS>   # or: fly secrets unset NAME
fly secrets deploy --config fly.cloud.toml
```

A setting in `fly.cloud.toml` changes by commit and deploy. Never change
`KRNL_CLOUD_DB_KEY_HEX`: the database and its backups open only with the original. Changing
`KRNL_CLOUD_COOKIE_KEY_HEX` signs every owner out of the dashboard but loses nothing.

## Turn billing and provisioning off

Comment out `KRNL_CLOUD_DODO_MODE` in `fly.cloud.toml` and deploy. Checkout and the webhook then
answer 404, owner exports and deletions answer 503, and the billing, provisioning and lifecycle
workers stop. Dodo keeps the webhooks it
could not deliver and retries them.

This is for hours, not days. Without the billing worker, nothing extends a workspace's paid access,
and the gateway closes a provisioned workspace once its recorded access runs out. Turn billing back
on in the same mode. A database pinned to `live` refuses `test`.

## Restore the control database

Two sources, newest first:

- **The operations bucket:** a verified snapshot every 15 minutes, 96 kept.
- **Fly volume snapshots:** daily, kept five days.

Whatever was written after the snapshot is lost: sign-in sessions, reservations, invites used,
and records of work the worker did. A workspace the worker created after the snapshot still exists
on Fly and in R2, and its keys are in escrow, but the restored database does not know it. List the
workspace apps in the Fly organisation and compare them with the restored `resources` rows before
reopening, and stop to ask if they differ.

The restored records can also be wrong about which trials sleep. The current build puts that right on
the first request. A build from before migration 029 cannot wake a trial: before you go back to one,
set `KRNL_CLOUD_TRIAL_SLEEP` and `KRNL_CLOUD_SOLO_SLEEP` to `"off"` and deploy, or start each `suspended` machine of an open
trial with `fly machine start`.

### From the operations bucket

1. On a trusted machine with the `KRNL_CLOUD_OPS_S3_*` values and `KRNL_CLOUD_DB_KEY_HEX` from
   VaultOS in the environment, pick and check the snapshot:

   ```sh
   krnl-cloud ops-restore-drill '<timestamp>-<sha256>.sqlite'
   ```

   It downloads that snapshot, checks its SHA-256, opens it with the key and reports its integrity
   and row counts. Then download the same object with any S3 client into `/secure/control.db` on
   encrypted storage, and check that its SHA-256 matches the name.

2. Hold the control plane. The machine keeps running, but the entrypoint does not start
   `krnl-cloud` while the hold file exists, so nothing has the database open:

   ```sh
   fly ssh console --config fly.cloud.toml -C 'touch /data/krnl-cloud.hold'
   fly machine restart <machine id> --config fly.cloud.toml
   ```

   The health check fails while held. That is expected.

3. Keep the current database beside it, and put the snapshot in its place:

   ```sh
   fly ssh console --config fly.cloud.toml -C "sh -c 'mkdir -p /data/replaced && mv /data/control.db* /data/replaced/'"
   fly ssh sftp shell --config fly.cloud.toml
   # sftp> put /secure/control.db /data/control.db
   fly ssh console --config fly.cloud.toml -C 'sha256sum /data/control.db'
   ```

   The SHA-256 matches the snapshot's name.

4. Release the hold and restart. The entrypoint gives the new file to the `krnl` user:

   ```sh
   fly ssh console --config fly.cloud.toml -C 'rm /data/krnl-cloud.hold'
   fly machine restart <machine id> --config fly.cloud.toml
   ```

5. Run the smoke check and `ops-status`. Delete `/secure/control.db` and, once the restore is
   settled, `/data/replaced/`.

### From a Fly volume snapshot

As for the pilot in [docs/fly.md](fly.md#restoring-production-for-real):

1. `fly volumes snapshots list <volume id> --config fly.cloud.toml` and pick one.
2. `fly volumes create krnl_cloud_data_restore_<yyyymmdd> --snapshot-id <id> --region sin --config fly.cloud.toml`.
   A new name, so Fly cannot attach the old volume by mistake.
3. Set `[mounts] source` in `fly.cloud.toml` to that name.
4. `fly machine destroy <old machine id> --config fly.cloud.toml` (its volume is kept).
5. `fly deploy --config fly.cloud.toml --ha=false --image registry.fly.io/<app>@sha256:<digest>` with the
   digest that was running, check that `fly machine list --config fly.cloud.toml` shows the new
   volume attached, run the smoke check, and commit the `fly.cloud.toml` change.

A machine that starts on an empty volume holds without serving, and its log says "there is no
control database at /data/control.db". Either the right volume is not attached, so attach it, or
the volume is new and needs a database. For a new volume, restore from the operations bucket as
above: the machine is already holding, so skip the hold file in step 2 and the move in step 3, put
the snapshot at `/data/control.db`, and restart the machine. Do not set `KRNL_CLOUD_INIT` to get
past it, which would make a new, empty control database there.

## The core image for new workspaces

`KRNL_CLOUD_FLY_IMAGE_DIGEST` sets the default for new workspaces and for
`ops-upgrade`. Changing it leaves existing Machines on their recorded digest.
To stop new workspaces getting a bad image, stage the previous reference and deploy it.

### Change an existing workspace

Allow a short outage. Tell the owner first. The core stops taking writes for the backup
and restarts on the same volume. Check the schema changes before you start.

1. Run **Publish the Cloud core image** on `main` in Actions. Use the full reference
   and commit from its summary. Check out that commit locally. Set `CORE_IMAGE` to
   `registry.fly.io/krnl-cloud-core@sha256:<64 lower-case hex digits>`.
2. [Deploy the control plane](cloud-deploy.md) from that same commit. Back up the control
   database before deploying migration 026. From the repository root run

   ```sh
   fly secrets set --config fly.cloud.toml --stage KRNL_CLOUD_FLY_IMAGE_DIGEST="$CORE_IMAGE"
   IMAGE=$(node krnl/tools/cloud-image.mjs cloud --host <ssh name>)
   fly deploy --config fly.cloud.toml --ha=false --image "$IMAGE"
   node krnl/tools/cloud-smoke.mjs --commit "$(git rev-parse HEAD)"
   ```

3. Run the operator commands as the dashboard user. List the workspaces, choose one
   with `differs` true and save its current digest. Set `WORKSPACE_ID` to its UUID.

   ```sh
   cloud_ops() {
     fly ssh console --config fly.cloud.toml -C "setpriv --reuid=krnl --regid=krnl --init-groups krnl-cloud $*"
   }
   cloud_ops ops-upgrade --list
   cloud_ops ops-upgrade "$WORKSPACE_ID" --dry-run
   cloud_ops ops-upgrade "$WORKSPACE_ID"
   cloud_ops ops-upgrade --list
   cloud_ops ops-status
   cloud_ops ops-review list
   ```

4. Check the reported commit against the publish summary. Check `differs` is false,
   `pending_target` is null and the workspace has a fresh backup and no review.
   Open the workspace and check the fix. Only then repeat for the others, one at a time.

The command checks the Machine, private address, workspace identity and health. The core then makes
a new verified backup while people go on writing: about two minutes for half a gigabyte, and the
command waits up to ten. Then the command fences writes, and the core sends what was written
meanwhile and reads it back. The workspace is read-only only from there on. If the core finds that
the two parts cannot stand for the whole database, it makes the whole backup again behind the
fence. That is also how it goes with a core from before this, and with `--allow-downgrade`, as an
older core would not keep the second part. The command waits up to three more minutes for the fence
to come down again. The command allows two minutes for the change,
including start and the workspace's own `/healthz` check. It checks the exact commit before
recording the digest. On failure it tries the previous image with the same time limit and
checks the original commit. A successful rollback still exits with an error. A failed
rollback closes the route. Check `ops-review list` and the backup reference in
`image_upgrade_audit`. Stop the rollout. `ops-review retry` only resumes incomplete
provisioning. When the reason is an image upgrade, repeat the same `ops-upgrade` command: it
checks the workspace again, opens its route and lifts the fence.

After an interruption, repeat the same command. An unfinished row in `--list` shows
`pending_target`. Until you resume, the workspace may stay read-only or offline and its
Machine jobs wait. Billing can still close access. If the default changed, pass the saved
target with `--to`. Never edit the Machine or the recorded digest by hand.

### Go back to a previous core

**An image rollback cannot undo a database migration.** On opening the volume,
`krnl-store` applies missing migrations and records their names. An older build refuses
a database with migrations it does not recognise. This can also defeat automatic rollback
even while customer writes are fenced. Prefer a forward fix. If the schema changed, rehearse
recovery on an isolated copy. Restoring the earlier backup loses later writes. The command
never restores data automatically.

The command ends with `backup`: the name of the workspace as it was right before the upgrade. Keep
it. `backup_ref` in `image_upgrade_audit` holds it too. Give it to `ops-restore-workspace --backup`.
It is the name of a whole backup, or of the last changes after one (`workspaces/<id>/changes/…`).
Such a state comes back complete or not at all, and it is kept for as long as the whole backup under
it: the newest 24. A core from before these names refuses one and restores nothing.

If the schema is compatible, set `PREVIOUS_IMAGE` to the full previous reference.
Check the original commit and the result as above.

```sh
cloud_ops ops-upgrade "$WORKSPACE_ID" --to "$PREVIOUS_IMAGE" --allow-downgrade --dry-run
cloud_ops ops-upgrade "$WORKSPACE_ID" --to "$PREVIOUS_IMAGE" --allow-downgrade
cloud_ops ops-status
cloud_ops ops-review list
```

Digests do not tell you which build came first. The command requires `--allow-downgrade`
for a previous digest, a different target from the configured image or a commit outside
the control plane build. It remembers previous commits for this workspace. For another
build supply `--commit <full SHA>` from the publish summary. Always check the release
order yourself before changing the configured default.

## Bring a workspace back onto a new disk

Use this when one workspace has lost its Fly volume or the host that held it.
Its Fly app, private address, bucket and escrow must still be intact. Rule out a
network fault first. A timeout alone does not prove the disk is gone. A sleeping
trial should wake when you open it. Stop if billing has closed access, an import
or upgrade is under way, or another review is open.

**Writes after the last copy are lost.** The core normally makes a whole backup every hour
and sends what changed since then every 30 seconds. Without `--backup`, the restore takes the
newest backup and puts those changes on top, so about the last half minute is lost. A backup
you name comes back as it was, without them. The receipt of an upgrade can name the last changes
too, and then those come back with it. A core that stopped sending can mean a longer gap:
the core's log says how many changes went on top and up to when. Tell the owner that time. Allow several minutes for a new volume and two
starts. In one drill, restoring 67 MB took seven seconds. That measured the
database restore alone. Each boot has up to two minutes for health checks.
A final backup can take up to ten minutes, plus time for an hourly backup to finish.

Run the commands as the dashboard user on the control machine, with migration 032
applied. Leave the dashboard running. Set `WORKSPACE_ID` to the workspace UUID.
Keep keys and tokens out of the command line.

```sh
krnl-cloud ops-status
krnl-cloud ops-review list
krnl-cloud ops-restore-workspace "$WORKSPACE_ID" --dry-run
```

Check the UTC time, size in bytes and full object name. `core_answers` says whether
the machine replied within 30 seconds. If it is `true`, the disk is not lost.
The dry run checks the verification marker and stored size. The core checks the
contents on restore. For the newest verified backup, run

```sh
krnl-cloud ops-restore-workspace "$WORKSPACE_ID"
```

To pin the copy you checked, set `OBJECT` to its full name, including
`workspaces/<workspace id>/backups/`. Use the same pair of commands for an older copy.

```sh
krnl-cloud ops-restore-workspace "$WORKSPACE_ID" --backup "$OBJECT" --dry-run
krnl-cloud ops-restore-workspace "$WORKSPACE_ID" --backup "$OBJECT"
```

If the core answers, the command refuses. For a planned replacement of a healthy
machine, use the following command instead. It fences writes and takes a final
verified backup. It always uses that copy, so it cannot take `--backup`.

```sh
krnl-cloud ops-restore-workspace "$WORKSPACE_ID" --replace-running
```

The route closes while the machine changes. The command removes the old machine
and keeps its disk. It creates an encrypted disk of the same size in Singapore, or of
10 GB when the old disk is gone and its size with it,
and boots the installed image with `KRNL_RESTORE=1` and the exact `KRNL_BACKUP_KEY`.
It checks the machine, health and workspace identity. It removes both settings,
starts again and repeats the checks before reopening. The core does not report
the source object over HTTP. Keep the returned `restore_id` and `backup` for the incident log.

If interrupted, repeat the same command with the same options. A failed step leaves
the route closed. Check the reason with `ops-review list`, fix it and repeat the
restore. Use `ops-review retry` only for provisioning. If Fly lost a create reply,
wait for the disk or machine to appear and repeat the restore. An empty list cannot
prove that creation failed. If nothing appears, reconcile the recorded request with
Fly before clearing any request timestamp. Never submit a second create on a guess.

If you lost the success reply, check the route and the audit row first.
Repeating `--replace-running` while its final backup is still the newest returns
`already restored` for the same machine and disk.

```sh
krnl-cloud ops-status
krnl-cloud ops-review list
```

Check active access, the installed digest, backup time and absence of a review.
Open the workspace. Check recent records and an attachment with the owner.
Confirm the next hourly backup advances the reported time after a write.

### Go back to the retained disk

This is a manual recovery. Use it only if the original disk is available and sound.
Agree how to preserve any writes made on the new disk first. Never run both copies.
Account removal deletes all the recorded disks.

1. In the encrypted control database, look up `workspace_restore_audit` by both
   `workspace_id` and `id`. Check `old_volume_id`, `new_volume_id`, `new_machine_id` and
   `image_digest` against Fly and `resources`. The old machine ID is historical.
   Stop if the IDs differ, the old disk is missing or a command is still running.
   If the restore stopped in review, first account for every create request and
   confirm which machine, if any, still exists. Keep the route closed.
2. Hold the control plane as in [Restore the control database](#from-the-operations-bucket).
   This takes all workspace routes offline. If the replacement took writes,
   fence it and take a verified backup. Use the workspace admin client with
   host `provisioning.krnl.internal` over the recorded Flycast address. Send
   `POST /api/admin/fence` with `{"readOnly":true}`, then
   `POST /api/admin/final-verified-backup`. Save the normal machine configuration.
   Stop and remove the replacement if present. Keep both disks. If the original
   machine still has its disk, keep it and skip the machine creation step.
3. In the same app, create one machine from the saved configuration on the same
   digest. Change the sole `/data` mount to `old_volume_id`. Keep the app secrets,
   WorkOS binding and private address. Leave init and restore settings unset.
4. Check private `/healthz` and `GET /api/admin/workspace-identity` with the workspace
   admin client. Confirm the UUID and the data. Recheck access and ownership.
   Fence the old copy and take a fresh verified backup as above. Only then
   lift the fence with `POST /api/admin/fence` and `{"readOnly":false}`.
5. In one control transaction for that workspace, set `resources.fly_volume_id` to
   `old_volume_id` and `fly_machine_id` to the ID of the machine you just checked.
   Record the fresh backup in `last_verified_backup` and `last_verified_backup_at`.
   For an abandoned attempt, set its `finished_at` and record the return to the
   old disk in `review`. Clear only that restore's `provision_review` and restore
   `upstream_addr` to `[<flycast_ip>]:80` after checking the generation and access.
   Keep the audit history so removal can find both disks. Release the hold and
   repeat the checks above.

## Take everything offline

Only if the control plane is doing harm (for example, writing wrong billing or provisioning
changes), hold it as in step 2 above, or stop the machine with
`fly machine stop <machine id> --config fly.cloud.toml`. Every workspace host stops answering until
it is back. Removing the DNS records does the same for longer and takes longer to undo.
