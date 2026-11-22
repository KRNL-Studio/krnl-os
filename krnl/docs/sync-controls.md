# Local sync controls

Sync supports one workspace per profile. The launch must set `KRNL_SYNC_ROLLOUT=1`
to opt in. The default is off. Enrollment and pause survive a restart. Desktop
uses a device root from `krnl-keys` under its launch profile. For isolated
processes, `krnl-serve --device-root-hex HEX --sync-loopback` supplies a
32-byte test root and limits sync to loopback.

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
`409 profile_conflict` means this operation or enrollment was refused.
`503 unavailable` means the core could not complete the operation.

| Action | Request fields and result |
| --- | --- |
| `status` | Returns the current status. |
| `opt_in` | Records opt-in. Relaunch the same profile if `restartRequired` is true. |
| `create` | `workspaceId`, `deviceName`. Enables an existing workspace as its signed-in owner. Returns `recoveryWords`. |
| `invite` | Returns `invitation`, an opaque, expiring, single-use member invitation. |
| `accept` | On an empty profile, `invitation`, `personName`, `deviceName` returns `request` and `recoveryWords`. On the inviter, `request` returns `welcome`. On the receiving profile, `welcome` installs the admission and starts catch-up. |
| `pair_offer` | On an enrolled device. Returns an expiring `offer`. |
| `pair_request` | On the receiving profile, `offer`, `deviceName` returns `request`. |
| `pair_challenge` | On the enrolled device, `request` returns `challenge`. |
| `pair_answer` | On the receiving device, `challenge` returns `answer` and comparison `code`. |
| `pair_compare` | On the enrolled device, `answer` returns comparison `code`. |
| `pair_approve` | On the enrolled device, send the `code` only after comparing the two displays. Returns `approval`. |
| `pair_accept` | On the receiving device, `approval` installs the admission. The signed person and app user are the same as the enrolling device's. Restart an unfinished pairing from the offer. |
| `recovery_info` | On a live member, returns `recovery`, signed workspace information. |
| `recover` | On an empty profile, `recovery`, `recoveryWords`, `deviceName` returns `request`. On a live member, `request` returns `welcome`. On the recovering device, `welcome` installs the admission. Recovery words stay on the recovering device. |
| `acknowledge_words` | Confirms the user saved the words so the core can clear its pending copy. |
| `pause` | `paused` boolean. Stops or resumes sync. Local edits can continue while paused after activation. |
| `leave` | Stops this profile permanently and preserves its database. Workspace administrators manage remote revocation separately. |
| `peer` | `address`, copied from another signed device's status when using direct loopback transport. |

Status contains `state`, `optedIn`, `rolloutEnabled`, `paused`,
`restartRequired` and `address` (null until sync is running). It can also
include the signed `workspaceId`, `personId` and app `userId`.

| State | Meaning |
| --- | --- |
| `off` | Sync is inactive. Includes opted-in profiles waiting for enrollment and paused profiles. |
| `starting` | Starting the enrolled profile and finishing recovery. |
| `catching_up` | Receiving signed history or finishing sign-in activation. |
| `up_to_date` | Active and caught up through the last completed round. |
| `offline_retrying` | A peer or local sync step is unavailable. The host retries with bounded backoff. |
| `removed` | The signed graph removed this device, or the profile was left. Sync is stopped. |
| `upgrade_required` | The profile needs a newer sync protocol. Sync is stopped. |
