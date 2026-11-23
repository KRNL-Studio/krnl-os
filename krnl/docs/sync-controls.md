# Local sync controls

Sync supports one workspace per profile. The launch must set `KRNL_SYNC_ROLLOUT=1`
to opt in. The default is off. Enrollment and pause survive a restart. An enrolled
profile also stops its endpoint when launched without the rollout switch. Desktop
uses a device root from `krnl-keys` under its launch profile. For isolated
processes, `krnl-serve --device-root-hex HEX --sync-loopback` supplies a
32-byte test root and limits sync to loopback.

After opting in, restart once to open the device root. No sync endpoint
opens until the profile is enrolled and its baseline is installed.

Send JSON to `POST /api/sync` on the core's loopback origin with the launch
`Authorization: Bearer <token>` header. The signed-in native profile is
the caller. An empty profile uses its local launch identity until the signed
workspace account arrives. Caller impersonation is refused. Public forms
ingress does not route these controls. Treat enrollment artifacts and recovery
words as secret. Transfer artifacts directly between the two local callers.

All requests have an `action`. Success is `{"status":{...}}` with any additional
fields below. Errors use `{"error":"code"}`. `401 unauthorized` means the launch
credential or loopback caller was refused. `400 invalid_request` means the
JSON or action is invalid. `403 rollout_disabled` means the launch cannot opt in.
With the rollout off, an authenticated `opt_in` returns this error. An
authenticated `status` still returns HTTP 200 with `rolloutEnabled: false`.
`409 profile_conflict` means this operation or enrollment was refused.
`503 unavailable` means the core could not complete the operation.
The `workspace_already_enrolled` and `profile_left` refusals also include a
plain `message`.

| Action | Request fields and result |
| --- | --- |
| `status` | Returns the current status. |
| `opt_in` | Records opt-in. Relaunch the same profile if `restartRequired` is true. |
| `create` | `workspaceId`, `deviceName`. Enables the selected owner workspace with a supported baseline. Returns `recoveryWords` until the owner acknowledges them. |
| `repair_import` | Before enrollment, the workspace owner sends `workspaceId` and an absolute local `archivePath` selected with the native file picker. Verifies the original legacy import in place. |
| `invite` | On the pinned authority device, a workspace administrator can create `invitation`, an opaque, expiring, single-use member invitation. |
| `accept` | On an empty profile, `invitation`, `personName`, `deviceName` returns `request` and `recoveryWords`. On the inviter, `request` admits the person, commits their app user and returns `welcome`. Retry the identical request to recover the same welcome. On the receiving profile, `welcome` installs the admission and starts catch-up. The profile signs in as the new person when their user row arrives. |
| `accept_historical` | On the authority device, `request` and `memberId` admit a signed invitation request for a member from the verified import. The authority selects the member explicitly after confirming the person. The welcome binds the original user and member IDs. Retry with the same request and member ID. |
| `pair_offer` | On an enrolled device. Returns an expiring `offer`. |
| `pair_request` | On the receiving profile, `offer`, `deviceName` returns `request`. |
| `pair_challenge` | On the enrolled device, `request` returns `challenge`. |
| `pair_answer` | On the receiving device, `challenge` returns `answer` and comparison `code`. |
| `pair_compare` | On the enrolled device, `answer` returns comparison `code`. |
| `pair_approve` | On the enrolled device, send the `code` only after comparing the two displays. Returns `approval`. |
| `pair_accept` | On the receiving device, `approval` installs the admission. The signed person and app user are the same as the enrolling device's. Restart an unfinished pairing from the offer. |
| `recovery_info` | On a live member, returns `recovery`, signed workspace information. |
| `recover` | On an empty profile, `recovery`, `recoveryWords`, `deviceName` returns `request`. On a live member, `request` returns `welcome`. On the recovering device, `welcome` installs the admission. Recovery words stay on the recovering device. |
| `read_pending_words` | No request fields. On a profile with its device root open, returns `recoveryWords` as a space-separated string or `null` if there is no pending copy. Works after relaunch and while paused. |
| `acknowledge_words` | Confirms the user saved the words. Clears the pending copy and returns status with `recoveryWordsPending: false`. |
| `pause` | `paused` boolean. Stops or resumes sync. Local edits can continue when pausing an already active launch. A paused restart needs resume before writes. |
| `leave` | Stops this profile permanently and preserves its database. |
| `devices` | On the pinned owner's device, returns live signed `devices` with `deviceId`, `personId`, `name`, and `local`. |
| `remove_member` | On the pinned owner's device, `memberId` is the app member ID. Retires the member and any sync devices enrolled to that person. The shared `members:remove` mutation performs the same operation. |
| `revoke_device` | On the pinned owner's device, `deviceId` is the signed ID from `devices`. Revokes that device and returns the signed `removal` hash. The person and their other devices keep their membership. |
| `handoff_authority` | On the current authority as the owner, send `successor` (the receiving device's `status.address.id`) and `expectedEpoch`. Returns a device-encrypted `transfer`. |
| `accept_authority` | On the named enrolled administrator device, send `transfer`. Returns the installed `authorityEpoch`. |
| `peer` | `address`, copied from another signed device's status when using direct loopback transport. |

Let both devices finish catch-up before transferring authority. Finish
outstanding reservations and release sends on the old authority first.
Retry an interrupted handoff using the same device and epoch to retrieve its
original transfer. Keep that artifact until the recipient confirms
installation. Runner keys stay on the devices that issued them. If runners
use the old device as their local API, keep it enrolled and able to reach the
new authority. Provider connections are provisioned separately on each device.

The current baseline path supports a native workspace with its owner,
projects, unrestricted channels, folders, pages, issues and database rows.
The welcome carries the workspace descriptor, the owner's public profile and their
original member ID. Projects, pages and issues use encrypted scope seeds.
Restricted folders and their rows travel in their own signed scopes. An
ordinary invitation grants no restricted folder access. An owner can create
the source from a workspace with a verified archive import. The signed
bootstrap pins the exact archive digest and importer plan. Shared rows retain
their own verified origin. The signed baseline preserves historical member IDs
and public labels for display. Access starts with a signed enrollment. Use
`accept_historical` to choose the existing member explicitly; the normal
invitation retains its scope checks.

A replica accepts imported attachment bytes under an authorized media claim
and retains the archive digest, plan and signed manifest ID with the storage
receipt. Import into a separate profile when a profile already uses device
sync. The importer exits with that instruction before applying any rows.

Source enrollment refusals return a plain `message` for Settings to display.
`sync_owner_required` returns HTTP 403 and `sync_workspace_missing`
returns HTTP 404. `sync_source_sign_in_required`, `sync_source_changed`,
`sync_channel_scope_required` and `sync_baseline_handoff_too_large` return
HTTP 409. `sync_enrollment_unavailable` returns HTTP 503.

### Deletions before opt-in

The source keeps completed deletion records locally and sends the live baseline to the new,
empty profile. A deleted row has no current scope, so its ID and previous
contents stay on the source. A deletion made after enrollment follows the
ordinary signed scope to replicas that already have the row. If a live
member still points at a deleted sign-in, resolve that membership before
enabling sync or keep the workspace local. If a deletion changes the
workspace while it is being enrolled, let it finish and retry.

### Enrollment and recovery

Welcome and approval payloads are encrypted to the recipient's enrolled device. The
receiving profile verifies the membership graph, principal and baseline hashes
before activation. Keep the signed request until the receiving profile accepts the welcome. For
loopback profiles, refresh the peer address after the issuing core restarts.
For pairing and recovery, restart an unfinished exchange from its first step.
A member's invitation can grant project metadata editing where it grants issue
editing, since issue number claims are project metadata.

Removing a member or device takes a signed cut at the owner's exact accepted
stream heads and advances the affected scope keys. Work beyond the signed cut is
withdrawn when remaining devices receive the removal. A former device can still
receive its own signed removal and the missing signed entries needed to verify
it. Once that arrives, its profile reports `removed` and stops accepting app
requests. Send device revocation to the pinned owner; revoking that device itself
requires an authority handoff first.

The pinned owner accepts `members:removeMany` with `workspaceId` and `memberIds`.
An operation ID returns the same completed and skipped entries on retry. A
member can use `members:leave` with `workspaceId` while the authority is
reachable. An agent checked in on the pinned owner's device can use
`member_remove` with the member's name or ID and their current name as `confirm`.

Use `members:setRole` to change a role and `members:setAccess` to change a
feature grant. Omit `projectId` to change the workspace-wide grant. The
authority signs the role, effective scope changes and cuts together. Losing
edit access cuts the affected streams and advances the epoch. A viewer can
still receive the new epoch, and a member with no grant is excluded from it.
A role change preserves the signed audiences of restricted folders.

The authority can accept a fresh signed invitation request for a returning
person when it names their existing signed identity and a new device. The
original app member ID remains, and the prior membership's device keys and
connections stay revoked. The standard invitation form on an empty profile
generates a new identity. Preparing a request with the existing identity
requires the person's recovery words and a client that can sign that request.

### Legacy imports

If `create` returns HTTP 409 `import_provenance_required`, ask the workspace
owner to select the original export. `repair_import` works before opt-in and
keeps the selected file on the device. It checks the file against the older
importer's creation stamps, records the full archive digest and row inventory,
and preserves later edits and creations as native rows. It changes neither app
rows nor the sign-in binding. A successful reply contains `repair.state` set
to `verified`, `workspaceId`, `verifiedRows`, `nativeRows` and
`alreadyVerified`. Retry `create` after verification.

Refusals return a plain `message`. The repair reports HTTP 409 with
`import_archive_unavailable`, `import_archive_wrong_workspace`,
`import_archive_mismatch`, `import_archive_invalid`, `import_row_unverified`
or `profile_conflict`. A row refusal also returns `row` with `table` and
`id`. HTTP 403 `import_repair_owner_required` means the owner must make the
request. A profile without its original file can continue to work locally.
An export made later cannot prove which rows the original import supplied.

For an attachment the older importer promoted from a page, issue or board
without a recorded archive checksum, repair checks the complete original
file bytes against the bytes stored in the profile. If a file cannot be
matched, `import_row_unverified` names its `_storage` row. Use the original
export containing those bytes or continue with the profile locally.

An already verified import keeps the plan that produced its rows. A profile
imported under plan 2 keeps that plan when a newer core verifies its original
export and when it turns sync on. Legacy repair records plan 1.

### People shared by two archives

A selected workspace can use an existing person introduced by another
verified local import. Baseline manifest version 3 adds a signed mapping from
that public user row to its original archive digest and plan. The signed
bootstrap authenticates the entire manifest. Secondary pins apply to those
user rows. Workspace data and files stay under the selected archive and its
signed scopes. Older devices refuse the version 3 welcome before enrollment.

One workspace can be active for sync in a profile. Other verified imported
workspaces remain local. Selecting either as the initial source keeps the
other's rows and keys out of the shared workspace.

### Switching the enrolled workspace

Calling `create` for another workspace returns HTTP 409
`workspace_already_enrolled`. The first workspace keeps its enrollment and
the other workspace stays available locally. Pausing sync stops the endpoint
and retains that enrollment. To sync the other workspace, create a separate
profile for it.

`leave` permanently stops sync and withdraws app access for that profile.
The profile's database is kept. A subsequent `create` returns HTTP 409
`profile_left`, including after restart.

Admission can return these additional errors.

| HTTP status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_join_request` | The request is malformed, its signatures are invalid, or the invitation is unknown. |
| 403 | `admission_authority_required` | The inviting device is no longer the pinned workspace authority. |
| 403 | `invitation_role_forbidden` | The caller cannot invite, the offered role exceeds their current role, or the invitation offers ownership. |
| 409 | `wrong_workspace` | The request names a different workspace. |
| 409 | `invitation_wrong_device` | The request must go back to the device that issued the invitation. |
| 409 | `invitation_expired` | The invitation expired before the signed admission was prepared. |
| 409 | `invitation_revoked` | The signed graph excludes the invitation, its issuer, or the admitted device. |
| 409 | `invitation_spent` | A different person already used the invitation. |
| 409 | `join_device_replay` | The invitation was reserved with a different request for this person, or the person is currently admitted or the device has already been enrolled. |
| 409 | `admission_scope_unavailable` | The new member cannot receive the supported baseline under current signed policy. |
| 409 | `historical_member_unavailable` | The selected member is unavailable, belongs to a different verified import, or is already bound to a signed person. |

On Unix, `krnld member-sync --db PATH --keychain PROFILE` runs the same
profile without a window. Run it against a profile that is already enrolled.
Tests can supply `--key-hex HEX --device-root-hex HEX --sync-loopback`.
Add `--port 0 --local-session /absolute/path` to request a loopback console
and a private launch credential file. The service removes its file on clean exit.
Add `--tunnel-config PATH` to enable public forms for the enrolled workspace.
The JSON file supplies `directory`, `hostname`, `workspace`, `executable`,
`tunnel` (UUID) and `credentials_file`. A configured connector can stay
running while its profile is withdrawn and will serve a temporary-unavailable
response. Remove the configuration and restart to disable the connector.

Status contains `state`, `optedIn`, `rolloutEnabled`, `paused`,
`restartRequired`, `recoveryWordsPending` (boolean), and `address` (null until
sync is running). The pending flag survives relaunch. Status never contains the
words. Read them explicitly before acknowledgement. Status can also include the signed `workspaceId`, `personId` and app `userId`.

The `attachments` object always includes `pendingFiles`, `pendingBytes` and
`blockedReason`. Counts are nonnegative integers. Bytes already saved on this
device are excluded from `pendingBytes`. A file remains pending while the core
verifies or publishes it, even after all of its bytes arrive. `blockedReason`
is `null` or `"disk_full"`. Freeing disk space lets receipt resume. Counts
remain visible during offline retry and pause. A removed profile or one
awaiting a protocol upgrade reports zero pending files and bytes, with no
blocker.

| State | Meaning |
| --- | --- |
| `off` | Sync is inactive. Includes opted-in profiles waiting for enrollment and paused profiles. |
| `starting` | Starting the enrolled profile and finishing recovery. |
| `catching_up` | Receiving signed history, finishing sign-in activation or finishing pending attachments. |
| `up_to_date` | Active and caught up through the last completed round. |
| `offline_retrying` | A peer or local sync step is unavailable. The host retries with bounded backoff. |
| `removed` | The signed graph removed this device, or the profile was left. Sync is stopped. |
| `upgrade_required` | The profile needs a newer sync protocol. Sync is stopped. |
