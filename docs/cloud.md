# KRNL Cloud control plane

`krnl-cloud` is the account dashboard and HTTP gateway for hosted KRNL OS workspaces. Owners
sign in with WorkOS AuthKit, reserve a slug and open their provisioned Solo or Team workspaces.
Team access is currently limited to the owner. Member management, invites to join a Team
workspace and seat changes are not yet available.

## Launch terms

- Solo costs $19 per month and includes one owner seat. Team costs $25 per seat per month,
  starting at two seats. The owner counts towards that minimum. Agents and read-only guests
  do not take seats.
- Billing is monthly. The 14-day trial requires a card. Each person and each team can start
  one trial.
- A failed payment moves the workspace to read-only after seven days. Suspended data is
  retained for 30 days.
- The launch region is Singapore (`sin`).

The constants live in `krnl/crates/krnl-cloud/src/policy.rs`. The dashboard applies the plan's
seat limits and launch region when it reserves a workspace. The billing and lifecycle workers
apply the payment grace and retention periods.

## Dashboard configuration

Run `cargo run -p krnl-cloud --locked` from `krnl/`. Supply the following values in the process
environment and keep the keys in VaultOS.

| Variable | Value |
| --- | --- |
| `KRNL_CLOUD_BASE_DOMAIN` | The lowercase DNS domain shared by the dashboard and tenant hosts. In production, use `krnlcloud.app`. |
| `KRNL_CLOUD_CALLBACK_URL` | One exact HTTPS callback ending in `/auth/callback`. The production value is `https://app.krnlcloud.app/auth/callback`. |
| `KRNL_CLOUD_LOGOUT_RETURN_URL` | One exact HTTPS sign-out return URL on the dashboard origin. The production value is `https://app.krnlcloud.app/`. |
| `KRNL_CLOUD_WORKOS_CLIENT_ID` | The WorkOS client ID for the dashboard. |
| `KRNL_CLOUD_WORKOS_ISSUER` | The exact HTTPS issuer URL for the WorkOS environment, such as `https://api.workos.com/user_management/client_123456789`. |
| `KRNL_WORKOS_API_KEY` | The server-side API key for AuthKit, Team organisations and owner memberships. |
| `KRNL_CLOUD_DB_PATH` | Path to the control SQLCipher file on a persistent volume. |
| `KRNL_CLOUD_DB_KEY_HEX` | 32 random bytes in hex for SQLCipher. |
| `KRNL_CLOUD_COOKIE_KEY_HEX` | A separate 32 random bytes in hex for session digests, CSRF and refresh-token encryption. |
| `KRNL_CLOUD_LISTEN` | Local HTTP listener. Defaults to `127.0.0.1:8080`. |
| `KRNL_CLOUD_TRUSTED_FLY_PROXIES` | Optional comma-separated proxy addresses or CIDRs. List only ingress peers trusted to set `Fly-Client-IP`. With no list, the gateway uses the TCP peer address. |

Serve HTTPS at the edge and preserve the incoming host when forwarding to the listener. The
dashboard pins the configured issuer and the dashboard client's JWKS. It checks the signed
`client_id` and requires any `aud` claim to include that same ID. Register the exact callback and
sign-out return URL in WorkOS before use.

For default issuer mode, copy `issuer` from the dashboard application's OpenID metadata at
`https://api.workos.com/user_management/<clientId>/.well-known/openid-configuration`. The
issuer can contain the environment's default client ID or use a custom auth domain. For
legacy or alternate modes, confirm the expected HTTPS issuer from the environment's WorkOS
configuration or with WorkOS support. Discovery publishes the default issuer in those modes.
Use the exact value, including any trailing slash, from the trusted source.
[WorkOS session token reference](https://workos.com/docs/reference/authkit/session-tokens),
[WorkOS logout reference](https://workos.com/docs/reference/authkit/logout)

Sign-in attempts expire after ten minutes and are consumed before the WorkOS exchange.
Dashboard sessions last at most 24 hours. When the WorkOS access token expires, access requires a
successful refresh for the same WorkOS user and session. The upgrade expires dashboard sessions
created before those WorkOS session details were stored. Sign out ends the local session and sends
the browser to WorkOS logout. The fresh sign-in check for future sensitive actions uses WorkOS's
signed `auth_time`. Keep the database and cookie keys when restarting the service so active
sessions remain usable.

## Workspace records

From `krnl/`, run `cargo run -p krnl-cloud --locked -- invite create owner@example.com`
with the dashboard's database path, database key and callback URL. Share the printed link
privately with the recipient. Invites expire after 14 days by default. The recipient opens
the link, signs in to WorkOS with the invited email verified, and submits the dashboard's
reservation form. A successful reservation uses the invite once.

`POST /workspaces` accepts `display_name`, `slug`, `plan` (`solo` or `team`) and `seats`.
JSON callers POST with the session cookie and the dashboard's hidden `csrf_token` value in the
`X-CSRF-Token` header. They can supply an `invite` string with the secret from the link fragment
or use the invite already bound to the session. The endpoint returns a stable workspace ID
and a `pending_checkout` status. The owner can read it at `GET /workspaces/{id}/status`.

A reservation holds a slug for one hour. An abandoned workspace keeps its ID and shows
`reservation_expired` after its slug is released. The gateway can use the unique assigned
`workspaces.slug` and desired `access_state` to decide whether a host can route. A pending
reservation lives in `slug_reservations`. Checkout must check that reservation and finalise an
assignment in one transaction before provisioning can open ingress.

Provisioning can attach resources to the immutable workspace ID, record actual progress in
`observed_state` and compare `generation` before applying changes. Billing tracks its own state in
`billing_state`. The control database keeps accounts and an audit trail for registration,
session changes and workspace reservations.

## Workspace gateway

The dashboard uses `app.<base-domain>`. A tenant uses one exact `<slug>.<base-domain>` host.
The gateway opens a route when the assigned workspace slug is active and its `resources` row
has a canonical private IP and port. Write the IPv6 form as `[address]:port`. The resource
row also holds the app and machine IDs. Keep tenant listeners on private ingress.

The gateway removes incoming forwarding headers and sends its own client IP and canonical host
to the core. It streams HTTP bodies and relays WebSocket upgrades. Admin, maintenance and
internal routes, deep health probes and legacy `__path` rewrites stay off tenant ingress.
The edge proxy in front of the gateway must enforce header-read timeouts.

For each hosted core set `KRNL_AUTH_MODE=workos`. Set `KRNL_ALLOWED_HOSTS` and `KRNL_PUBLIC_ORIGIN`
to the tenant host and its HTTPS origin. Solo cores bind the owner's immutable WorkOS ID
with `KRNL_WORKOS_SUBJECT`. Team cores bind their organisation with `KRNL_WORKOS_ORG_ID` and
map the WorkOS admin role with `KRNL_WORKOS_ADMIN_ROLES=admin`. Pin `KRNL_WORKOS_JWKS_URL`
and `KRNL_WORKOS_ISSUER` to the dashboard's WorkOS client. Configure
`KRNL_WORKOS_AUDIENCE` when that client issues an audience claim, and set
`KRNL_WORKOS_ALLOWED_ORIGIN` to the exact dashboard HTTPS origin.

Before enabling Team purchases, create or verify the environment-level `admin` role slug in WorkOS.

Opening a workspace refreshes the owner's WorkOS session. For Team the dashboard requests a
token for the workspace's organisation and checks the signed `org_id` against its binding.
The browser gets a one-use handle valid for up to a minute. It posts the handle to the tenant's
`/auth/session` with credentials.
The gateway checks ownership and routing again and passes the WorkOS token to the private core.
The core sets the workspace's host-only session cookie. WorkOS bearer tokens enter through the
handoff. The tenant's own session token authorises its browser API calls. When the core asks the
browser to sign in again, the gateway sends it back to the dashboard.

## Billing in test mode

Set `KRNL_CLOUD_DODO_MODE=test` and supply `BASE_URL`, `API_KEY`, `WEBHOOK_SECRET`,
`SOLO_PRODUCT_ID` and `TEAM_PRODUCT_ID` with the prefix `KRNL_CLOUD_DODO_TEST_`.
Test mode accepts Dodo's test API origin or a local double on a loopback address.
The live adapter reads the same suffixes under `KRNL_CLOUD_DODO_LIVE_` and uses a
separate database. Leave the mode unset to keep billing disabled.

Register `POST /webhooks/dodo` on the dashboard origin. Use distinct monthly USD
products with a 14-day free trial and leave “Start the trial without a card” unchecked.
Enable “Prevent Trial Misuse” under Settings → Subscriptions. Disable Adaptive
Currency in the Dodo dashboard. Verify checkout charges USD with a non-US billing
address before opening paid signup.
Keep “Allow Subscription Updates” in the Customer Portal off while seat changes are
unavailable. Set Dodo's retry and grace period for the launch terms. The local cap is
seven days. Checkout shows the recurring amount before tax and the estimated first
charge date if the owner qualifies for a trial. Dodo shows any amount due immediately
before the owner confirms.

An interrupted checkout stays on hold while the worker looks for its provider records.
If Dodo supplies neither a session ID nor a matching subscription and payment,
an operator must verify the outcome before releasing the hold. The control database's
`billing_review` table lists non-USD payments and conflicts with multiple matching
subscriptions. Use the provider references to review the affected charges in Dodo.
The first verified entitlement queues one provisioning job. The stock binary runs the worker
when billing and workspace escrow are configured. With no escrow settings it leaves the jobs
queued. Before allocating Fly resources for Team, the worker creates one WorkOS organisation
using the workspace UUID as its external ID and as the basis for its idempotency key. It records
the unique, immutable `workspaces.workos_org_id` binding and assigns the WorkOS `admin` role
to the owner. A missing or conflicting WorkOS organisation sends the job to operator review.
An existing owner membership must be active and have the `admin` role. The worker checks both
the organisation and the membership again immediately before opening Team ingress.
Owners see `provisioning`, `ready` or
`needs_attention` while billing access is active. The worker sets
`KRNL_CLOUD_WORKSPACE_ID` to the workspace's canonical lowercase hyphenated UUID on each
boot. The core binds it to the database on first init. Before opening ingress, the worker
restarts the private core without `KRNL_INIT` and checks the persisted identity. Over Flycast,
the worker uses the workspace admin token to create the purchased workspace and its owner on
the core and request the first verified backup. The core checks that the backup opens with its
database key and that R2 holds the same bytes.
The worker records the backup reference and its creation time before opening ingress.
A rejected private request (HTTP 401 or 403) or a bootstrap conflict moves provisioning to `needs_attention`.
If a reply is lost, the core returns the same receipt on retry with the same database key,
bucket and prefix.

### Suspend and resume

When verified billing no longer grants access, reconciliation closes ingress and queues
suspension for a provisioned workspace. The worker advances the route generation and
disconnects in-flight HTTP streams and WebSockets from the old generation. It fences the
private core, takes a fresh verified backup, then stops the Fly machine. Provisioned machines
have autostart disabled. Once Fly confirms the stop, the worker records a 30-day retention
deadline and queues the owner's suspension email. If the final backup fails, ingress stays
closed and the machine and volume are held for operator review.

If billing recovers during retention, the billing transaction cancels unclaimed removal jobs.
If a removal has already been claimed or started, the workspace stays closed for operator review.
The resume worker checks for removal again, starts the original machine and verifies readiness
and the mounted workspace identity. It lifts the write fence before reopening ingress and
clearing the retention deadline.
Removal and purge execution are outside this worker. Before deploying the updated control
plane, upgrade existing machines to a core build with the private fence and final backup
endpoints and record the installed image digest.

## Workspace key escrow

Use a dedicated private S3-compatible bucket for escrow, separate from all workspace buckets.
Keep it independent of the control database and omit lifecycle expiration. Scope the worker's
S3 credentials to this bucket. On R2, use a bucket lock to protect records from deletion and
overwriting. The bucket must support atomic conditional creates and strongly consistent reads.
[R2 bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/)

Supply all six required variables together. Partial configuration fails at startup, including
when billing is disabled. Full escrow configuration activates the worker when billing is enabled.
Use distinct values for the worker key and recovery public key.
Keep the same bucket, worker key and recovery key across worker restarts and control database restores.

| Variable | Value |
| --- | --- |
| `KRNL_CLOUD_ESCROW_KEY` | 32 random bytes in hex, dedicated to the worker copy. Keep a backup in VaultOS. |
| `KRNL_CLOUD_ESCROW_RECOVERY_PUBLIC_KEY` | The offline X25519 public key, as 32 bytes in hex. |
| `KRNL_CLOUD_ESCROW_S3_ENDPOINT` | The HTTPS S3 origin, for example `https://<account>.r2.cloudflarestorage.com`. |
| `KRNL_CLOUD_ESCROW_S3_BUCKET` | The dedicated private escrow bucket name. |
| `KRNL_CLOUD_ESCROW_S3_ACCESS_KEY_ID` | The bucket-scoped S3 access key ID. |
| `KRNL_CLOUD_ESCROW_S3_SECRET_ACCESS_KEY` | Its S3 secret access key. |
| `KRNL_CLOUD_ESCROW_S3_REGION` | Optional signing region. Defaults to `auto` for R2. |

The Fly worker also needs `KRNL_CLOUD_FLY_TOKEN`, `KRNL_CLOUD_FLY_ORG`,
`KRNL_CLOUD_FLY_IMAGE_DIGEST` and `KRNL_CLOUD_FLY_GATEWAY_NETWORK`. Workspace R2 allocation
uses `KRNL_CLOUD_CLOUDFLARE_ACCOUNT_ID` and `KRNL_CLOUD_CLOUDFLARE_TOKEN`. When billing and
escrow enable the worker, missing or invalid provider settings fail startup.

The object named `<workspace-uuid>` holds the database key and admin token. The object named
`<workspace-uuid>/r2` holds the separately issued R2 credentials. Each object is written once.
Keep a separate encrypted backup of the bucket contents and retain the workspace UUIDs with
the workspace backups so recovery can start without the control database.

If the worker stops after Cloudflare issues an R2 token, check the workspace's
`resources.r2_token_id` and its `<workspace-uuid>/r2` escrow object. If the object is
definitely absent, the one-time secret is lost. Confirm the recorded token belongs to the
workspace, then revoke that ID with the
[Cloudflare account token delete API](https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/delete/).
Use the configured account ID and an operator token with Account API Tokens Write.
Confirm revocation and leave the recorded ID in the journal for operator review.

### Offline recovery

Keep the private recovery key offline in VaultOS. It is 32 random bytes in hex. On an offline
Mac or Linux machine, export it to a private file on encrypted storage and derive the public key
with `krnl-cloud escrow-public-key recovery-private.hex`. Only the public key goes to the server.

Before provisioning the first customer, set `WORKSPACE_UUID` to a fresh UUID. Run the first
command with the worker's configured escrow keys in the environment. It seals a local record
with disposable data. Transfer the record and UUID to the offline machine, then run the second
command with the actual private key from VaultOS. Confirm that recovery succeeds and remove the
canary files and the exported private key.

```sh
krnl-cloud escrow-canary "$WORKSPACE_UUID" canary.escrow
krnl-cloud escrow-recover "$WORKSPACE_UUID" keys canary.escrow recovery-private.hex canary.json
```

For recovery, download the original escrow objects from the private bucket using an operator S3
profile. Preserve their exact bytes and workspace UUID. Transfer the files to the offline machine.
Run these commands there with `WORKSPACE_UUID` set to the canonical UUID from the object keys.

```sh
krnl-cloud escrow-recover "$WORKSPACE_UUID" keys workspace.escrow recovery-private.hex workspace-keys.json
krnl-cloud escrow-recover "$WORKSPACE_UUID" r2 workspace-r2.escrow recovery-private.hex workspace-r2.json
```

The first file contains `db_key_hex` and `admin_token`. The second contains `access_key_id` and
`secret_access_key`. The command creates new files with mode `0600` and sends no recovered values
to standard output. Keep recovery files on encrypted storage. Return recovered secrets to VaultOS
or the intended restore process and remove the working copies of the secrets and private key.

Version 1 objects start with the eight ASCII bytes `KRNLESC1`, followed by the 32-byte recovery
public key, 32-byte HPKE encapsulated key, 96-byte recovery ciphertext, 16-byte recovery tag,
12-byte worker nonce, 96-byte worker ciphertext and 16-byte worker tag. Both copies bind the
magic bytes, raw workspace UUID and a kind byte (`1` for keys or `2` for R2). HPKE uses Base mode,
X25519-HKDF-SHA256, HKDF-SHA256 and AES-256-GCM with the ASCII info `KRNL Cloud escrow v1 recovery`.
The worker uses AES-256-GCM with the binding followed by the record's public key through nonce as
associated data. The plaintext is the 32 raw database key bytes and 64 ASCII hex admin token bytes,
or the 32 ASCII hex access key ID bytes and 64 ASCII hex secret access key bytes.

## Customer email

Set `KRNL_CLOUD_RESEND_API_KEY` to enable delivery. `KRNL_CLOUD_RESEND_FROM` defaults
to `KRNL Cloud <support@krnl.studio>`. Verify the sending domain in Resend first.
Replies go to `support@krnl.studio`.

Billing continues to queue notices while email is unconfigured. Notices wait
for a verified owner address and expire at their relevant deadline. The outbox
holds unresolved attempts after 23 hours or when the verified recipient changes.
Use the outbox ID to investigate delivery in Resend before taking any action.

## Operations and monitoring

Set `KRNL_CLOUD_OPERATOR_TOKEN` to a random bearer token from VaultOS. Send it in the
`Authorization` header to `GET /api/operator/ops` on the dashboard host. The endpoint
returns 404 with the token unconfigured and 401 for missing or invalid credentials.
The gateway blocks the operator namespace on tenant hosts. Responses use `no-store`.

Send workspace telemetry as JSON to `POST /api/operator/workspaces/{id}/telemetry`
on the same host with the same bearer token. Reports can include
`last_verified_backup_at`, `writer_active`, `volume_used_pct`, `cpu_seconds`,
`r2_bytes` and `observed_at`. Successful reports return 204. The control database
keeps the newest verified backup timestamp. Live fields are held in memory and
reset on restart. The server uses receipt time when `observed_at` is omitted.
A backup receipt for a workspace whose provisioning resources have yet to be
created returns 409.

The snapshot reads the control database and process counters. It makes no tenant
requests. It reports each workspace's access, billing and observed states, image
digest, backup and pending job ages, and review status. Usage fields are null until
recorded. Fleet totals include active entitlements, current provisioning jobs,
suspended entitlements and workspaces needing review. HTTP counts cover 4xx and 5xx
responses and tenant 502, 503 and 504 responses. They reset on process restart.
Healthy checkout polls age from their scheduled due time. Failed checkout polls
and pending webhooks age from the checkout or receipt time. Subscription
reconciliations age from the original due time, including during retry backoff.
Ages and Unix timestamps are in seconds.

| Alert | Condition |
| --- | --- |
| `payment_job_lag` | A healthy checkout poll is at least five minutes overdue, or other pending billing work is more than five minutes old. |
| `stale_verified_backup` | An active workspace with an active writer has gone more than two hours without a verified backup. In the absence of a writer report, ready and running workspaces are treated as active writers. With no recorded receipt, age is measured from workspace creation. |
| `volume_high` | Recorded volume usage exceeds 80%. |
| `operator_review_required` | The workspace has a provisioning review or an open billing review. |
| `control_db_backup_stale` | Operations backup is configured and the newest verified control backup is more than 30 minutes old or missing. |

### Control database backup and restore drill

Supply the four required S3 settings together. Partial configuration fails startup.
Use a dedicated private operations R2 bucket and credentials scoped to it, with
permission to list, read, write and delete objects. Keep the control database key in
VaultOS. The same key is needed to open a backup.

| Variable | Value |
| --- | --- |
| `KRNL_CLOUD_OPS_S3_ENDPOINT` | HTTPS S3 origin. Loopback HTTP is supported for local tests. |
| `KRNL_CLOUD_OPS_S3_BUCKET` | Dedicated private operations bucket. |
| `KRNL_CLOUD_OPS_S3_ACCESS_KEY_ID` | Bucket-scoped S3 access key ID. |
| `KRNL_CLOUD_OPS_S3_SECRET_ACCESS_KEY` | S3 secret access key. |
| `KRNL_CLOUD_OPS_S3_REGION` | Optional signing region. Defaults to `auto`. |
| `KRNL_CLOUD_OPS_S3_PREFIX` | Optional slash-separated prefix. Defaults to the bucket root. |
| `KRNL_CLOUD_OPS_BACKUP_INTERVAL_SECS` | Optional interval override for tests. Defaults to 900 seconds. |

The worker snapshots the encrypted database at startup and every 15 minutes. It
reads back and checks the SHA-256 before publishing the `.verified.json` marker
beside `<prefix>/control-db/<timestamp>-<sha256>.sqlite`. It keeps the snapshot it
just published and up to 95 other verified snapshots, ordered by timestamp. It
also prunes unmarked snapshots last modified more than an hour ago. Use a bucket
lifecycle rule to abort abandoned multipart uploads.
If you expire objects under this prefix, allow for the required recovery window.

```sh
krnl-cloud ops-status
krnl-cloud ops-backup-control
krnl-cloud ops-restore-drill
krnl-cloud ops-restore-drill '<timestamp>-<sha256>.sqlite'
```

`ops-status` reads the existing database at `KRNL_CLOUD_DB_PATH` and, when configured,
looks up the latest backup marker. Process HTTP counters appear as null in CLI
output. `ops-backup-control` uses the same database and prints the new marker.
`ops-restore-drill` selects the latest verified backup or the named snapshot. It
checks the SHA-256, opens the copy with `KRNL_CLOUD_DB_KEY_HEX` in a private
temporary directory, and reports the integrity check and row counts for accounts,
workspaces, subscriptions, resources and jobs. The drill removes its working copy
when it exits and uses only the bucket and key settings.
