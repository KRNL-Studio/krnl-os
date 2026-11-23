# Hosted backup

Hosted backup saves encrypted copies of a synced workspace so you can recover
it if you lose every device. In 0.1.0, it covers a workspace with **one person**.
That person can have several enrolled devices. If you still have a working
device, [pair from it](device-sync.md#add-another-device-of-your-own) to get
your workspace back on a new device.

A completed checkpoint covers the shared work and attachments it contains.
Keep your device credentials, provider sign-ins, and runner working files
separately. Reconnect integrations after restoring. Work that exists only
after the last complete checkpoint can be lost when every device is gone.

## Turn on backup

1. On the owner's device that manages the workspace, turn on
   [Device sync](device-sync.md#turn-on-sync-for-an-existing-workspace).
   Go to **Settings → General → Backup** and choose **Turn on backup**.
2. Enter the **Recovery words** you saved when you turned on device sync.
   If this is your only enrolled device, choose **Turn on backup**. Follow
   the approval steps below if you have other devices.
3. Choose **Copy recovery kit** and save the full kit somewhere private away
   from this device. Then choose **I saved the kit**.
4. Choose **Back up now** and check **Last checkpoint**. If the app says
   **There is no complete checkpoint yet.**, keep this device and its data
   until a checkpoint completes.

The recovery words prove who you are. The recovery kit holds what KRNL OS
needs to find and open your encrypted backup, including the recovery words. Keep the full kit away from
your devices so it survives their loss. Treat it like a password. Anyone
with the kit can recover the workspace.

### Approve backup on other devices

1. Start **Turn on backup** from the device that manages the workspace and
   choose **Copy approval request**.
2. For each other enrolled device you can still use, open **Backup**, choose
   **Approve backup on this device**, paste the request, and choose **Approve
   backup**. Choose **Copy signed approval** and send it back to the first
   device.
3. If a listed device is lost, choose **Remove this device** beside it and
   confirm. The device loses access to new work. Changes it never shared can
   be lost. Get any remaining approvals from the current request.
4. Paste the approval replies on the original device, one per line, and choose
   **Check approvals and turn on backup**. Save the kit and wait for a
   completed checkpoint.

## Restore after losing every device

1. Open KRNL OS with a new, empty profile. Choose **Restore from a kit** on
   the welcome screen.
2. Enter a **Device name** and paste your **Recovery kit**. Choose **Review
   checkpoint** and check the saved time.
3. To replace all earlier devices, select **I have lost every earlier device
   and want to use this checkpoint.** Choose **Restore this checkpoint**.
   Quit and reopen the same profile if asked. Use **Resume restore** if the
   app returns to its start page, then choose **Open workspace** when available.

If the app says **The workspace’s signed settings changed after this
checkpoint. This copy cannot open for writing.**, choose **Open read-only
copy**. Browse the saved work and use **Export recovered copy** to save a ZIP.
This keeps the checkpoint available to read while the workspace stays closed
to edits and sync.

If **Review work from lost devices** appears after restore, check each
outcome before you choose **Mark as done** or **Do not retry**. Automatic
runner starts and scheduled work stay paused after restore.

## When Backup is unavailable

If the app build has no hosted backup configuration, the **Backup** section
and **Restore from a kit** are absent. A configured app can show **Backup is unavailable. Try again in a moment.**
if the hosted store cannot complete the request. If the service has no
backup bucket, it answers **Hosted backup is unavailable. Try again.** Ask
the operator to check its setup.

### For operators

Use a dedicated private R2 bucket for encrypted checkpoints. Set
`KRNL_BACKUP_R2_BUCKET`, `KRNL_BACKUP_R2_ACCOUNT_ID` or
`KRNL_BACKUP_R2_ENDPOINT`, and the bucket credentials
`KRNL_BACKUP_R2_ACCESS_KEY_ID` and `KRNL_BACKUP_R2_SECRET_ACCESS_KEY`. Give the
service the private `KRNL_BACKUP_RECEIPT_SEED` and build the app with its
matching `KRNL_BACKUP_RECEIPT_PUBLIC_KEY`. Apply the hosted database migrations
before serving backup requests and keep the jobs schedule running.

[Self-hosting setup](self-hosting.md) · [Backup store setup](backup-protocol.md#3-limits-retention-and-operations) · [Release setup](release-runbook.md#1-settle-the-release-scope-and-freeze-the-commit)
