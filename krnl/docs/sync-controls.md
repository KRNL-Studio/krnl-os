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
`409 profile_conflict` means this operation or enrollment was refused.
`503 unavailable` means the core could not complete the operation.

| Action | Request fields and result |
| --- | --- |
| `status` | Returns the current status. |
| `opt_in` | Records opt-in. Relaunch the same profile if `restartRequired` is true. |
| `create` | `workspaceId`, `deviceName`. Enables a native single-owner workspace with a supported baseline. Returns `recoveryWords` until the owner acknowledges them. |
| `invite` | Returns `invitation`, an opaque, expiring, single-use member invitation. |
| `accept` | On an empty profile, `invitation`, `personName`, `deviceName` returns `request` and `recoveryWords`. On the inviter, `request` returns `welcome` for an already admitted request. Admission of a new person returns `principal_unavailable` on this base. On the receiving profile, `welcome` installs the admission and starts catch-up. |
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
| `leave` | Stops this profile permanently and preserves its database. Workspace administrators manage remote revocation separately. |
| `peer` | `address`, copied from another signed device's status when using direct loopback transport. |

The current baseline path supports a native workspace with its owner,
projects, unrestricted channels and issue rows. Imported profiles, restricted
audiences and larger baselines require a scoped baseline transfer. Welcome
and approval payloads are encrypted to the recipient's enrolled device. The
receiving profile verifies the membership graph, principal and baseline hashes
before activation. Retry an unfinished artifact exchange from its first step.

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

| State | Meaning |
| --- | --- |
| `off` | Sync is inactive. Includes opted-in profiles waiting for enrollment and paused profiles. |
| `starting` | Starting the enrolled profile and finishing recovery. |
| `catching_up` | Receiving signed history or finishing sign-in activation. |
| `up_to_date` | Active and caught up through the last completed round. |
| `offline_retrying` | A peer or local sync step is unavailable. The host retries with bounded backoff. |
| `removed` | The signed graph removed this device, or the profile was left. Sync is stopped. |
| `upgrade_required` | The profile needs a newer sync protocol. Sync is stopped. |
