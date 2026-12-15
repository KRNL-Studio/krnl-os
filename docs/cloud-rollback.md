# Rolling back the KRNL Cloud control plane

How to undo a bad control plane deploy. [docs/cloud-deploy.md](cloud-deploy.md) is the deploy.
**None of this has been rehearsed yet.** Run each procedure once on a rehearsal app before relying
on it in production.

Every command names `--config fly.cloud.toml`. Without it, flyctl acts on the pilot (`fly.toml`).

## First, what still works

- The control plane is one machine. While it is down or held, the dashboard **and every workspace
  host** stop answering, because the gateway is the same process.
- The workspace cores are separate Fly apps. They keep running, keep their data and keep backing up
  to R2 whatever happens to the control plane.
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
| New workspaces get a bad core image | [Change the core image](#the-core-image-for-new-workspaces) |

After any of them: run `node krnl/tools/cloud-smoke.mjs --commit <the commit now running>`, check
`krnl-cloud ops-status` and the ops alerts, and note what happened in the ops log.

## Roll the image back

```sh
fly releases --config fly.cloud.toml --image
fly deploy --config fly.cloud.toml --ha=false --image registry.fly.io/<app>@sha256:<previous digest>
```

Pick the last release that was good. The rolling deploy stops the machine, starts the old image on
the same volume and waits for `/healthz`. Then run the smoke check with that release's commit.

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
5. `fly deploy --config fly.cloud.toml --ha=false`, check that `fly machine list --config fly.cloud.toml`
   shows the new volume attached, run the smoke check, and commit the `fly.cloud.toml` change.

A machine that starts on an empty volume holds without serving, and its log says "there is no
control database at /data/control.db". Either the right volume is not attached, so attach it, or
the volume is new and needs a database. For a new volume, restore from the operations bucket as
above: the machine is already holding, so skip the hold file in step 2 and the move in step 3, put
the snapshot at `/data/control.db`, and restart the machine. Do not set `KRNL_CLOUD_INIT` to get
past it, which would make a new, empty control database there.

## The core image for new workspaces

`KRNL_CLOUD_FLY_IMAGE_DIGEST` names the image the worker gives to **new** workspaces. Each
provisioned workspace keeps the digest recorded for it in `resources.installed_image_digest`, and
the worker checks its machine against that record. So:

- To stop new workspaces getting a bad image, set the previous digest and deploy the secret.
- There is no supported way yet to move existing workspaces to another image. Do not change a
  workspace machine's image by hand: its record would no longer match. Stop and plan that change.

## Take everything offline

Only if the control plane is doing harm (for example, writing wrong billing or provisioning
changes), hold it as in step 2 above, or stop the machine with
`fly machine stop <machine id> --config fly.cloud.toml`. Every workspace host stops answering until
it is back. Removing the DNS records does the same for longer and takes longer to undo.
