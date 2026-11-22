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
| `enable` | `recoveryWords` verifies the signed owner. Returns `approvalDraft` if other devices must sign. Supply their newline-separated `approvals` to activate and receive the kit. |
| `approve_backup` | `request` is the signed approval request from another owner device. Returns `signedApproval`. |
| `show_kit` | `recoveryWords` recovers a kit whose first reply was lost or whose display was closed before acknowledgement. |
| `acknowledge_kit` | Records that the owner saved the kit. The control stops returning it after acknowledgement. |
| `checkpoint` | Takes a checkpoint immediately or resumes the pending upload. The previous checkpoint remains available until the service verifies the new one. |
| `preview_restore` | `kit` verifies a signed checkpoint timestamp and exact checkpoint reference in an empty profile. It reserves the checkpoint while the person reviews it. The profile stays closed. |
| `declare_total_loss` | `kit`, `deviceName`, and the exact previewed `checkpoint` authorize the owner-signed recovery transition. The service receipts the transition before the profile opens. Retry with the same kit and profile after interruption. |
| `recovery_work` | Lists unfinished fences recorded at the checkpoint for the restored owner. |
| `record_recovery_work` | `epoch`, `index`, and `decision` save an owner note. |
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


On a fresh profile, **Restore from a kit** opens the local recovery page.
That page uses the authenticated backup control while ordinary app routes
are closed. After reopening the profile, use **Resume restore** from device
Settings if the app has returned to its start page.

If you have a surviving device, pair from that device. If every earlier
device is lost, review the checkpoint time and explicitly confirm the loss.
The new device opens at that checkpoint's data frontier. Later writes from
retired devices are outside the accepted cuts, and fresh scope keys protect
new content. If the service has witnessed new controls missing from the
checkpoint, the protocol cannot verify the current native graph from receipt
hashes alone. This copy stays closed, even with the kit and confirmation.

### Work recorded in the checkpoint

On the recovered owner device, **Review work from lost devices** shows the
unfinished authority reservations captured by the checkpoint. **Mark as done**
records that the owner considers the work done. **Do not retry** records the
owner's decision to leave it alone. Both are local notes. They cannot confirm an
external outcome or stop a process running elsewhere.

| Effect | Checkpoint evidence | Recovery rule |
| --- | --- | --- |
| Runner launch | Captured runner reservation or start | Mark as done after checking the outcome, or record do not retry. Automatic launches remain paused. |
| Release delivery | Captured release reservation or start | Check the delivery destination before marking done. Do not retry if the destination cannot confirm the outcome. |
| Work queue claim | Captured claim reservation or start | Mark done after checking the worker's result, or record do not retry. The review does not acknowledge a queue message. |
| Scheduled job | The scheduler's local jobs and due times are excluded | There is no per-job review entry. The recovered scheduler remains paused. |
| Other authority operations | Captured reservation or start | Record a note after identifying the operation. Recovery cannot infer the outcome from a reservation. |

Work recorded only on the lost devices after the checkpoint is outside the
review. A complete signed retirement ledger is still required to resume native
singleton execution. A total-loss declaration alone cannot establish which
earlier effects reached their destinations.

### Turning on backup with other devices

Backup v1 supports one signed workspace member. When that owner has more than
one enrolled device, the device turning on backup lists each other device and
prepares a signed approval request. On each named device, open **Settings →
Backup**, choose **Approve backup on this device**, paste the request, and
approve it. Copy each reply back to the original device, one per line. No
recovery words, backup locator, credentials, or private keys are in the exchange.
Preparing or signing an approval makes no hosted request.

Each approval covers the current native control head, workspace, backup ID,
and trusted receipt key. Membership and control changes can invalidate a
request. If a device will never answer, revoke its enrollment before
starting again. The current Settings screen has no device revocation control. Every device still enrolled must approve before the service
receives the activation.
