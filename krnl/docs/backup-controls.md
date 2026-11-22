# Local backup controls

Backup is off by default. The desktop profile must already have a signed
single-owner device-sync workspace to turn it on. Turn it on from the
current workspace authority. If other devices are enrolled, the backup
activation also requires their signed upgrade acknowledgements.

Send JSON to `POST /api/backup` on the desktop core's loopback origin with
the launch `Authorization: Bearer <token>` header. The local signed profile
is the caller. The public forms router does not serve these controls.
Responses are private and must not be cached. Treat the kit and recovery
words as secrets.

| Action | Request fields and result |
| --- | --- |
| `status` | Reads this profile's backup state and last verified checkpoint. This is a local read. |
| `enable` | `recoveryWords` verifies the signed owner. Saves random backup encryption material in the profile's keychain entry, activates backup, and returns the kit. |
| `show_kit` | `recoveryWords` recovers a kit whose first reply was lost or whose display was closed before acknowledgement. |
| `acknowledge_kit` | Records that the owner saved the kit. The control stops returning it after acknowledgement. |
| `checkpoint` | Takes a checkpoint immediately or resumes the pending upload. The previous checkpoint remains available until the service verifies the new one. |
| `preview_restore` | `kit` verifies a signed checkpoint timestamp and exact checkpoint reference in an empty profile. It reserves the checkpoint while the person reviews it. The profile stays closed. |
| `declare_total_loss` | `kit`, `deviceName`, and the exact previewed `checkpoint` authorize the owner-signed recovery transition. The service receipts the transition before the profile opens. Retry with the same kit and profile after interruption. |
| `disable` | `recoveryWords` verifies the owner, publishes terminal disable and removes the local backup keys. The service deletes its encrypted copies and retains the tombstone that prevents replay. The workspace and local attachments stay on this device. |

A successful response contains `status` and any action-specific result.
A refusal responds with `{"error":"code"}`. The content of an invalid kit or
attachment is never returned in an error.

| Error | What the user sees |
| --- | --- |
| `unauthorized` | Reopen KRNL OS to sign in to the same profile. |
| `wrong_kit` or `wrong_words` | Use the full kit or the existing owner's words. |
| `profile_conflict` | Open an empty profile for restore. |
| `restore_incomplete` | The checkpoint is behind the service's verified history. The staging profile remains closed. |
| `changed_backup` | The backup or authority changed. Check the other device before retrying. |
| `recovery_reserved` | Another device is restoring it. |
| `disabled` | The service can no longer restore this locator. |
| `missing_attachment` | A required file is unavailable. The previous verified checkpoint is still saved. |
| `damaged_backup` | A downloaded checkpoint part failed verification. |
| `keychain_unavailable` | Unlock the profile's keychain and retry. |
| `unavailable` | The core or service could not complete this step. |

A restore installs signed state, verifies attachment bytes, and rotates the
affected scope keys before the workspace opens. Work started after the
checkpoint might still be running elsewhere. Native singleton operations
stay fenced until the authority ledger reconciles those outcomes. External
credentials and integrations must be connected again separately.

Hosted backup stores encrypted checkpoints. Device sync still uses its own
peer transport. With backup off, the app sends no hosted backup requests.
Hosted backup is unavailable in the isolated Mac walk profile.


If you have a surviving device, pair from that device. If every earlier
device is lost, review the checkpoint time and explicitly confirm the loss.
The new device opens at that checkpoint's data frontier. Later writes from
retired devices are outside the accepted cuts, and fresh scope keys protect
new content. If the service has witnessed new controls missing from the
checkpoint, the protocol cannot verify the current native graph from receipt
hashes alone. This copy stays closed, even with the kit and confirmation.
