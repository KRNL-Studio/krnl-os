# Device sync

Device sync keeps one workspace in step across devices running KRNL OS. Your
devices send encrypted workspace changes directly or through a relay. The relay
forwards traffic. For a server-held copy of your work, turn on
[hosted backup](backup.md) separately.

Use the current desktop app on both devices. Start on the workspace owner's
signed-in profile. Use a fresh installation or empty profile on each device that is joining or pairing.
Keep at least one device with the workspace reachable while a new device catches
up.

## Turn on sync for an existing workspace

1. Open the workspace. In **Settings → General**, find **Device sync** and choose
   **Turn on device sync**.
2. If asked, quit and reopen KRNL OS with the same profile. Return to **Device
   sync**, choose **Turn on device sync** again, enter a **Device name**, and
   choose **Turn on sync**.
3. Under **Save your recovery words**, store the words somewhere private and
   safe. Then choose **I’ve saved my recovery words**. If you quit before saving
   them, return to **Device sync** and choose **Show recovery words**.

Existing shared pages, issues, and supported attachments stay in the workspace
and can reach the other devices. A restricted folder and its contents go only
to people in its audience. Credentials stay on the device that holds them.
Shared run records can appear on other devices. A runner's session and working
directory stay on its device.

If **Device sync** is missing, your build or launch may have sync switched off.
For an operator launching the desktop app or native core, set
`KRNL_SYNC_ROLLOUT=1` in the app's launch environment. Each profile still opts in
through **Settings** and must reopen once. A profile can sync one workspace.
If enrollment stays **Off** on a profile that already contains several
workspaces, keep that profile and its local data. Ask support before moving
work to another profile.

## Add another device of your own

Use pairing for a second device that belongs to you. Keep **Settings** open on
both devices and transfer each message privately.

1. On your existing device, choose **Add another device → Make pairing offer**.
2. On the new device, open **Settings** from the KRNL OS menu. Choose **Pair
   this device**. If asked, reopen the same profile and choose it again. Paste
   the **Pairing offer**, enter a **Device name**, and choose **Make pairing
   request**.
3. Paste the **Pairing request** on the existing device. Choose **Make pairing
   challenge**. Paste the resulting **Pairing challenge** on the new device and
   choose **Make pairing answer**.
4. Paste the **Pairing answer** on the existing device and choose **Show
   comparison code**. Compare the codes on both screens. If they match, choose
   **The codes match on both devices** and **Approve device** on the existing
   device. If the codes differ, start again with a new offer.
5. Paste the **Pairing approval** on the new device and choose **Finish pairing**.
   When it has caught up, check **Signed in as** and choose **Open workspace**.

### Check progress in Settings

| What you see                   | What it means                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| **Off**                        | This profile is not syncing.                                                                           |
| **Starting**                   | The device is getting ready to sync.                                                                   |
| **Catching up**                | The device is receiving workspace changes. Files can keep arriving after their pages appear.           |
| **Up to date**                 | This device has caught up with the changes it can currently reach.                                     |
| **Offline, trying again**      | Sync will try again automatically.                                                                     |
| **Paused**                     | Sync has stopped on this device until you choose **Resume sync**.                                      |
| **Removed from the workspace** | This profile has stopped syncing and lost workspace access. Data already on its storage remains there. |
| **This app needs an update**   | Update KRNL OS on this device before it can sync again.                                                |

**Files still to arrive** shows how many attachments are pending. Look for the
amount **left to receive** or **Checking and saving files.** If you see
**This device’s disk is full. Free up space to finish receiving files.**, free
space on that device. When shown, **Direct** or **Through relay** with a host
describes the last completed transfer. It can change on the next transfer.

## Invite, change access or remove someone

1. On the device that manages invitations, usually the one where the owner
   turned on sync, open **Device sync**. Choose **Invite a person → Make
   invitation** and send the **Invitation** privately.
2. On the other person's empty profile, open **Settings**, choose **Join with
   an invitation**, and complete the restart if asked. Paste the **Invitation**,
   enter **Your name** and a **Device name**, then choose **Make join request**.
   Save the recovery words and send the **Join request** to the inviter.
3. On the device that made the invitation, paste their **Join request** and
   choose **Make welcome message**. Send the **Welcome message** privately.
   Keep the original request until the other person joins. **Get the same
   welcome message** resends the response for that request.
4. The other person pastes the **Welcome message** and chooses **Join
   workspace**. After **Up to date** and **Signed in as** appear, choose **Open
   workspace**.

A new invitation makes the person a **Member**. On the owner's device that
manages invitations, use **Settings → Members & access** to review **Owner**,
**Admin**, **Member**, or **Guest** roles. Choose **Access** beside a person,
select a **Role**, and choose **Save**. Owners and admins can manage the
workspace. Members and guests depend on their grants. For a guest, review
both project access and any **Whole workspace** grant. A restricted folder
has its own audience. Review that audience separately.

To remove a person, open **Members & access** on the owner's device, choose
**Access** beside the person, then **Remove from workspace → Remove**.
The person and their enrolled devices lose access to new work. Their shared
contributions remain under their name. Removing one device leaves that person's
other devices enrolled. If **Backup** is available, the owner can choose
**Remove this device** next to a lost device on the device turning on backup.
[Backup device approvals](backup.md#approve-backup-on-other-devices)

To withdraw the current profile, open **Device sync → Leave device sync** and
confirm. This permanently ends sync and workspace access for that profile while
keeping the local database. Use **Pause sync** if you want to resume later.
After a member or device is removed, changes the remaining workspace never
received from that member or device may be lost.

## Work offline and reconnect

Keep working in an open workspace when its peers are unreachable. Changes
remain on the device that made them until they reach another device. Reconnect
to a peer and look for **Up to date**. If you previously chose **Pause sync**,
choose **Resume sync**. Resume before editing after reopening a paused profile.

Two people can change different fields on the same issue while apart and see
both updates after catching up. If you both change the same page property, check the result after reconnecting.
Review and resolve any conflict the app shows before relying on that value.

## Attach files

1. Open a page and choose **Page settings**.
2. Under **Attachments**, choose **Attach file**. The limit is **Up to 100 MiB
   per file.**
3. If you see **Files must be 100 MiB or smaller.**, split or reduce the file
   before attaching it. The receiving device needs enough space for its copy.

## When sync cannot continue

| What you see                                                                                                                                        | What to do                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| **A workspace owner can turn on device sync.** or **Ask a workspace owner to turn on sync from their own signed-in profile.**                       | Ask the owner to start from their profile.                                           |
| **Open an existing workspace on this device before turning on sync.**                                                                               | Open the workspace first.                                                            |
| **Select the workspace owner's sign-in on this device and try again.**                                                                              | Switch to the owner's sign-in.                                                       |
| **Workspace data or the selected sign-in changed during enrollment. Try turning on sync again.**                                                    | Finish changes or switching accounts before retrying.                                |
| **A channel has a legacy private audience. Move it into a restricted folder with the same audience before sharing.**                                | Review the folder audience before moving the channel.                                |
| **Create a folder with the access you want and copy the items you need there.**                                                                     | Create the new folder and set its audience before copying.                           |
| **This profile is already enrolled for another workspace. Use a separate profile to sync this workspace.**                                          | Keep the first workspace on its profile. Open a separate profile for the second one. |
| **This profile has permanently left device sync. Use a separate profile to turn on sync.**                                                          | Use a new profile.                                                                   |
| **This workspace's membership or scope information exceeds the enrollment limit. Contact support before sharing.**                                  | Keep this workspace local until you have a supported way to enrol it.                |
| **This device could not finish preparing the workspace for sync. Reopen the app and try again.**                                                    | Reopen the same profile before retrying.                                             |
| **This app needs an update**                                                                                                                        | Update KRNL OS before trying to sync again.                                          |
| **Enter an HTTPS relay address without a path or credentials.**                                                                                     | Enter your operator's HTTPS relay origin, or clear the address to use the defaults.  |
| **This window cannot use device sync. Reopen KRNL OS and try again.**                                                                               | Reopen the desktop app.                                                              |
| **KRNL OS could not read this request. Check what you pasted and try again.**                                                                       | Copy the whole message again from the current exchange.                              |
| **This profile cannot complete that step. Check that you are on the right device. If you pasted text, check that it is from the current exchange.** | Check the two profiles before starting a new exchange.                               |
| **Device sync is not available for this launch of KRNL OS.**                                                                                        | Ask your operator whether sync is available for this launch.                         |
| **Device sync could not finish that step. Try again in a moment.**                                                                                  | Check the devices are reachable and retry the current step.                          |

### Invitation and import refusals

| What you see                                                                                                                                                                            | What to do                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| **This join request could not be verified. Ask the person to copy their full join request and paste it here again.**                                                                    | Use the full request from the current invitation.                                |
| **Open Device sync in Settings on the device that manages invitations for this workspace. Make a new invitation there and use that same device to accept the join request.**            | Move both inviter steps to that device.                                          |
| **Your workspace role cannot give this access. Ask a workspace administrator to make a new invitation on the device that manages invitations.**                                         | Ask that administrator to invite the person.                                     |
| **This join request is for a different workspace. Open that workspace’s Settings on the device that made the invitation.**                                                              | Switch to the workspace named by the exchange.                                   |
| **Paste this join request into Device sync on the device that made the invitation.**                                                                                                    | Return to the issuing device.                                                    |
| **This invitation has expired. Make a new invitation and ask the person for a new join request.**                                                                                       | Start a new exchange.                                                            |
| **This invitation or one of its devices was removed from the workspace. Ask a workspace administrator for a new invitation.**                                                           | Use a new invitation from a current administrator.                               |
| **Someone else already used this invitation. Make a new invitation for this person.**                                                                                                   | Make one invitation for each person.                                             |
| **The workspace already has a request or an admission for this person or device. Retry with the original join request. For another device of the same person, use Add another device.** | Reuse the original request or pair the device.                                   |
| **The workspace’s sharing settings prevent this person from receiving the data needed to join. Ask a workspace administrator to review their access.**                                  | Ask the administrator to check the grants.                                       |
| **Choose this workspace's original export file to verify its import before turning on sync.**                                                                                           | The owner chooses the original file in **Verify the original workspace export**. |
| **Select the original workspace export file. If it is unavailable, this profile can still be used locally.**                                                                            | Keep using this profile locally until you have the original.                     |
| **This export is for another workspace. Select the original export for this workspace.**                                                                                                | Check which workspace the export came from.                                      |
| **The file does not match this profile's import history. Choose the unmodified original export, or keep using this profile locally.**                                                   | Use the unmodified original or stay local.                                       |
| **This export could not be verified. Choose the original KRNL workspace export.**                                                                                                       | Use the original KRNL OS export.                                                 |
| **This row cannot be matched to the original export. Keep this profile and try the unmodified original export or a backup with the original row history.**                              | Keep the profile and look for the original data.                                 |
| **Only the workspace owner can verify this export.**                                                                                                                                    | Ask the owner to verify it.                                                      |
| **The file picker could not open. Reopen Settings in KRNL OS and try again.**                                                                                                           | Use Settings in the desktop app and choose **Choose original export** again.     |

## What stays on its device

- Inbox notifications and their read status stay on the device that received
  them. Shared comments and mentions still appear in their conversations.
- Personal saved issue views stay where you saved them.
- Shared page content travels. Editor revision checkpoints stay where they were
  recorded.
- Shared run records travel. A runner can resume a conversation only where its
  session and working directory are stored.
- Device credentials, keys and provider sign-ins stay local. Reconnect a
  provider on a device that needs it.

## Choose a relay

KRNL OS tries to connect devices directly and can use a relay when it cannot
reach the other device directly. A relay helps two devices connect. Have both
devices available to send and receive the changes.

If your build shows **Relay settings**, you can choose a relay for this device.

1. Open **Settings → General → Device sync → Relay settings**.
2. Under **Preferred relay on this device**, enter the HTTPS address from your
   operator. Leave the field empty to use the default relays.
3. Choose **Save relay**. When you see **Restart KRNL OS to use this relay.**,
   quit and reopen the same profile. Repeat on each device that needs the
   preference.

[Relay diagnostics for operators](../krnl/crates/krnl-sync/README.md)
