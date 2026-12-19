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
| `KRNL_CLOUD_INIT` | `1` on the very first start only. Without it, `krnl-cloud` and `krnl-cloud invite` refuse to make a new, empty control database at `KRNL_CLOUD_DB_PATH`, and the image's entrypoint holds the machine instead of starting it (docs/cloud-rollback.md). Unset it once the control plane runs. |
| `KRNL_CLOUD_COOKIE_KEY_HEX` | A separate 32 random bytes in hex for session digests, CSRF and refresh-token encryption. |
| `KRNL_CLOUD_LISTEN` | Local HTTP listener. Defaults to `127.0.0.1:8080`. |
| `KRNL_CLOUD_TRUSTED_FLY_PROXIES` | Optional comma-separated proxy addresses or CIDRs. List only ingress peers trusted to set `Fly-Client-IP`. With no list, the gateway uses the TCP peer address. |

To deploy it on Fly.io, use `krnl/Dockerfile.cloud` and `fly.cloud.toml`, and follow
[docs/cloud-deploy.md](cloud-deploy.md). [docs/cloud-rollback.md](cloud-rollback.md) undoes a
deploy. `GET /healthz` on the dashboard host, or on the machine's own address, checks the control
database and answers 200 or 503. A workspace host's `/healthz` is that workspace's core.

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
the browser to WorkOS logout. The fresh sign-in check for workspace deletion uses WorkOS's signed `auth_time`. Keep the database and cookie keys when restarting the service so active
sessions remain usable.

## Workspace records

From `krnl/`, run `cargo run -p krnl-cloud --locked -- invite create owner@example.com`
with the dashboard's database path, database key and callback URL. Share the printed link
privately with the recipient. Invites expire after 14 days by default. The recipient opens
the link, signs in to WorkOS with the invited email verified, and submits the dashboard's
reservation form. A successful reservation uses the invite once.

Sign-up is invite-only unless `KRNL_CLOUD_SIGNUP=open`. With it open, anyone who signs in with a
verified email can reserve a workspace without an invite, and the signed-out page offers
"Create an account". A valid invite still works and is still used up. The usual limits hold: 10
attempts a minute per owner, 60 a minute in all with an invite, three unpaid holds per owner, and
one free trial per owner. Attempts without an invite have their own limit of 60 a minute in all,
so open sign-up traffic never holds back someone with an invite. Open sign-up also caps unpaid
holds made without an invite at 200 at once, across all owners. Past it, the form answers "try
again in an hour", and invites still work. This bounds the slugs held, but someone with many
verified accounts can still fill it, so watch the reservations while sign-up is open. Any other
value of `KRNL_CLOUD_SIGNUP` stops the service at start.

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

### Desktop app sign-in

The KRNL OS desktop app signs in to KRNL Cloud through the system browser, as RFC 8252 asks of a
native app. It uses an authorization code with PKCE (S256) and a loopback redirect,
`http://127.0.0.1:{port}/callback`, on a port the app opens for that one sign-in. The dashboard is
the authorization server. The person signs in to WorkOS on the dashboard, and the WorkOS refresh
token stays sealed in the control database. The protocol is in krnl-api `cloud_device.rs`; the
dashboard side is krnl-cloud `device.rs`; the app side is krnl-desktop `remote_homes/cloud.rs`.

Why this flow, and not the others:

- A device code (RFC 8628) asks the person to type a code from the app into a browser. That is the
  pattern phishing copies, and the app has a browser and a loopback port, so it gains nothing.
- A custom URL scheme needs the scheme registered with each operating system, and any app can claim
  it. A loopback IP address cannot be claimed by another app while ours listens on it.
- Handing the app WorkOS tokens directly would put a long-lived WorkOS refresh token on the device.

What the app holds is a device grant (`krnlcd1.`), kept in the system keychain with an ECDSA P-256 key
the app made at sign-in. Every request with the grant carries a signature over the method, path,
time and the grant's hash (`x-krnl-device-proof`, within two minutes of the dashboard's clock), so a
copied grant is no use without the key. When a proof's signature is good but its time is outside the
window, the dashboard answers 401 with `{"error":"proof_clock","now":…}`. The app signs once more with
the dashboard's time and never takes that answer as a sign-out, so a computer whose clock is off still
signs in and keeps its grant. Each grant has its own WorkOS session. A grant ends when
WorkOS refuses its refresh, after 30 days unused or 90 days in all, when the app signs out, or when
the owner revokes it under "Signed-in apps" on the dashboard.

With the grant the app asks for a workspace token (`krnlgw1.`) for one workspace the person owns.
It lasts ten minutes at most, never longer than the WorkOS access token sealed inside it, and only
the gateway can open it. The gateway checks the token's host, workspace, route generation and grant
(still live, still the owner's) on every request, then passes the WorkOS token to the private core as
its browser handoff does. Hosted cores need no change, and a raw WorkOS bearer is still refused at the
gateway. The app sends a workspace token only to the address the dashboard names for that workspace.

The app signs in to `https://app.krnlcloud.app`. A debug or smoke build takes another dashboard from
`KRNL_CLOUD_URL` (https, or http on a loopback address for a KRNL Cloud run locally). A release build
takes it only for a dashboard on this computer's loopback, so nothing outside the app can point it at
another site. Before it opens the browser, the app checks that a dashboard answers there. The WorkOS
redirect URI stays the dashboard's own `/auth/callback` (`KRNL_CLOUD_CALLBACK_URL`): the browser comes
back to the dashboard first, and the dashboard sends it on to the app's loopback port with a one-use
code that lasts two minutes. The device keeps the name the person approved on the dashboard's page.

A Cloud home that cannot be opened is only sent back to the sign-in when KRNL Cloud refused the
grant. KRNL Cloud out of reach, or a workspace that is suspended or not running yet, shows the home
as offline and keeps the sign-in. A workspace token the gateway refuses (after a restart or a resume
moved its route on) is fetched again once before anything is reported.

Moving a workspace from this computer into KRNL Cloud is not open yet. A hosted core does not mount
the move routes, and the gateway keeps `/api/admin` off tenant ingress. The desktop app says so in
Settings and leaves KRNL Cloud homes out of the move dialog. Operators can
[bring in a frozen backup or hosted export](#bring-an-existing-workspace-into-krnl-cloud)
when the owner buys a new workspace.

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

If billing recovers during retention, the resume worker starts the original machine, verifies
its readiness and workspace identity, and lifts the write fence before reopening ingress.
Once removal starts, the workspace stays closed. Before deploying the updated control plane,
upgrade existing machines to a core build with the private fence, final backup and export
endpoints and record the installed image digest.

### Owner exports

These routes are available on the dashboard host. They require the owner's dashboard session.
Include the dashboard CSRF value in `X-CSRF-Token` on POST requests.

The dashboard links each workspace past checkout to `/workspaces/{id}/manage`, a page with an
export button and a delete form that call these routes and the deletion route below. It shows the
download link, unlock key and SHA-256 when the export is ready, and sends the owner to `/reauth`
when a deletion needs a fresh sign-in. It says that deletion cannot be undone and cancels exports,
and while that page is making an export its delete button waits.

| Method and path | Result |
| --- | --- |
| `POST /workspaces/{id}/export` | Queues an export or returns the existing pending request with HTTP 202, `export_id` and `status`. Returns HTTP 429 when the workspace has two outstanding exports awaiting generation or cleanup. |
| `GET /workspaces/{id}/exports/{export_id}` | Returns status. A ready export includes `unlock_key_hex`, `sha256`, `bytes`, `expires_at` and `download_url`. |
| `GET /workspaces/{id}/exports/{export_id}/download` | Streams the encrypted archive to the authenticated owner. |

Active workspaces export a consistent live snapshot. Suspended workspaces export from the
verified final backup while the machine stays stopped. The workspace must be provisioned and
active or suspended within retention. The archive includes attachment bytes. Live Fly exports
use `KRNL_EXPORT_SCRATCH_DIR=/tmp` on the machine filesystem, separate from the mounted
database volume. The core checks scratch capacity for the database, hydrated files and archive.
It excludes browser sessions, device grants, hosted credentials and the cloud workspace binding.
The worker uses a new AES-256-GCM export key and seals it in the control database. The owner
receives an email when the archive is ready. Status and download return HTTP 410 from 24 hours
after the request or when workspace deletion starts. The worker then removes the export from R2.

Verify the downloaded file against the reported SHA-256. Supply the unlock key via
`KRNL_SNAPSHOT_KEY_HEX` when running `krnl-serve snapshot import --in workspace.krnl`.
Set the destination's database key separately and use `--rebind-owner auto:local` for a local
profile where the original owner was the sole workspace owner.

### Confirmed deletion and retention expiry

`POST /workspaces/{id}/delete` requires the owner's session, the dashboard CSRF header and a
JSON body whose `confirm_slug` exactly matches the assigned slug. The WorkOS authentication
must be within five minutes. HTTP 403 with `reauth_required` links to `/reauth`, which requests
fresh WorkOS authentication. A confirmed request returns HTTP 202 and closes access immediately.
`recovery_deadline` is the time removal started. A repeat request after completion returns
HTTP 200 with `physical_expiry_at`. At the end of 30-day retention, the worker starts the same
deletion process for suspended workspaces after billing reconciliation confirms that access has
expired. A processing renewal defers deletion for its workspace. If it settles without
extending access, retention deletion can proceed after a two-hour confirmation window past the
retention deadline even if the subscription is still on hold or paused. A missing checkout reply
defers removal until the checkout expires and the worker
checks for matching subscriptions and payments. A provider outage defers retention deletion.

The control database records each completed deletion step and retries from the journal. The
worker verifies future billing is cancelled, closes routing, clears pending handoffs, and
removes Fly machines, volumes and apps. It then removes R2 objects and multipart uploads,
deletes the bucket and revokes its token. For team workspaces, the worker verifies and
deletes the WorkOS organisation before recording completion. If escrow is locked, the journal records an operator
tombstone for the escrow records that remain. The physical expiry date accounts for Fly's
residual encrypted copies. The workspace UUID and slug remain permanently reserved, with
billing and invoice references intact. Late payment and resume requests cannot reopen it.
[Fly data retention](https://fly.io/legal/security-questionnaire/)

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

Set `KRNL_CLOUD_ALERT_EMAIL` to an operator address to have these alerts emailed through Resend,
which also needs `KRNL_CLOUD_RESEND_API_KEY`. An address that is not one, or one without the Resend
key, stops the service at start. The control plane checks every minute. It sends one email when
the list of alerts changes, a reminder every 24 hours while the same list stays open, and one when
the last alert clears. Emails go at most once every 15 minutes: a change inside that time waits,
and the next email has the list as it is then, so an alert that comes and goes cannot flood the
mailbox. It records what it sent in the control database, so a restart does not send the same list
again. Live telemetry is held in memory only, so after a start it waits 15 minutes before its first
check, to let workspaces report again. A workspace that has not reported by then can still add or
drop an alert. A send that Resend refuses is retried on the next check with the same idempotency
key. Each line names the alert and the workspace's slug and ID, never a name, an email address or
workspace content. Without the address nothing is emailed, and the alerts stay readable from the
route above and `ops-status`. Usage alerts depend on telemetry, so `volume_high` is emailed only
while workspaces report it.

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

## Bring an existing workspace into KRNL Cloud

This is an operator procedure for a new purchase. The desktop move routes stay closed.
Hold the reservation before checkout. The usual worker allocates the volume, escrowed keys,
bucket and bucket credentials. It waits before creating a machine. This avoids a live database
swap, an exposed empty workspace and a second writer. Even an unused, ready workspace is too late.

The operator stages one trusted source in private encrypted database copies. The command keeps
the internal workspace and user IDs so references still work. It sets the Cloud UUID and workspace
row binding, moves the owner to the buyer's WorkOS subject, copies the files and restores the new
backup to compare counts and hashes. The first boot restores that exact backup behind a persistent
write fence. The worker restarts without restore settings, checks the binding and takes a verified
backup before it waits for permission to open. Only the worker can lift the fence and publish the
route. The usual lease, billing, generation, Team organisation and admin membership checks apply.

### Access and addresses

- Confirm that the buyer is entitled to the source data. A backup must have the named
  `workos|user_...` binding. For an export, the operator names the owner by email. Either
  must be the sole active owner and the recorded creator. The user row and authorship stay.
  The new sign-in is `workos|<buyer subject>`. Solo pins that subject. Team pins the purchased
  organisation and checks the buyer's admin membership. Only the buyer has dashboard access.
- **All other humans, including guests, lose interactive access on both plans.** Their user
  and membership rows, roles, grants and history stay. The command lists the affected members
  and refuses to continue without `--accept-human-access-loss`. Get the owner's agreement
  first. Postpone if they need access. There is no member management workaround.
- Agent members and device and workspace API keys keep their IDs, scopes, expiry and revocation
  state. **A key held by a guest or former operator can still work.** Review and revoke unwanted
  keys on the source before freezing it. A hosted export only admits keys the exporter included
  with credentials. Withheld keys stay unusable. The importer drops deleted projects from scopes.
- Old browser sessions, token invites, device tokens, pending pairing codes, room codes,
  Dev Mode site connections and MCP clients, grants, codes and tokens do not transfer as
  working credentials. Sign in again.
  The dashboard's own invites have no connection to the source. Form publications keep their
  hashes and enabled state. Change the origin on existing form URLs and test a submission.
  A withheld or unpublished link stays unavailable. A hash alone cannot recover a lost URL.
- A backup carries companion records and database-local seals. The Cloud machine does not
  receive the standalone host's `WHAT_CHANGED_ENCRYPTION_KEY`, `WHATS_TRUE_ENCRYPTION_KEY`
  or external service settings. An export omits companion credentials. Arrange to relink
  what changed? and what's true? and check callbacks before relying on them. Defer the move
  if required integrations cannot be configured. A workspace export only transfers what is in
  that file. A separate inbox archive, live run credentials and external connector state are
  outside it. Drain runs and pending uploads first.

There is no alias. The gateway routes one slug, the core checks the allowed host, cookies are
host-only and desktop grants and OAuth resources depend on the origin. A cross-host redirect
can drop authorisation, cannot migrate sockets and could send data to the wrong service.
Keep the old domain under control. Serve a static notice there once the old writer is retired.
Do not forward credentials, form tokens, query strings, webhooks or API requests.

1. Stop runners before the freeze. Once the new core is ready, change `url` to the exact
   HTTPS tenant origin in each private `krnld` home config. Rename the file under
   `<state>/homes/` from `<old-host>.json` to `<slug>.krnlcloud.app.json`. Keep mode 0600
   and check `krnld homes`. For the older kit update `~/.atlas/agent.json` or `ATLAS_CONFIG`,
   and change any `ATLAS_URL` override in services and local MCP clients. Keep the key private.
   Start one runner and check its existing agents before starting the rest. Pair again using
   `krnld pair` if the key was withheld or rotated. Revoke superseded keys.
2. The Cloud image workflow does not currently request the signed hosted kit in
   `krnl/Dockerfile.serve`. Check the signed manifest and signature before relying on kit setup
   or updates. Never turn off signature checks. Publishing the signed kit is separate work.
3. Sign in from the dashboard and add the Cloud home on desktop. Change remote MCP to the
   new origin's `/api/mcp` and authorise again. Leave WorkOS on the dashboard callback.
   Register other providers' exact new callbacks and webhook URLs, reconnect them, check
   signing settings and replay missed deliveries once. Old message text and absolute links
   are unchanged. Replace the origin for ordinary deep links. Reissue signed file URLs.

### Operator runbook

Rehearse both images and the full data size in isolation first. Migration 017 requires a
matching control plane on rollback. Check free space for scratch on the control machine
(two encrypted databases with hydrated files, journals and backup spools) and for restore
on the 3 GB workspace volume. Allow for two copies of the compact database, the encoded
backup and 64 MiB of headroom on that volume. Keep an independent backup throughout. Use a
private terminal without tracing or session capture. Never put source keys in arguments,
temporary files or Fly secrets.

1. Deploy the new control plane and pin a core image with bring-in support. Have the buyer
   reserve a slug and **pause before checkout**. Check the UUID from the reservation and
   independently verify the buyer's WorkOS subject and the source owner. Set `OP` to the
   operator's short name, `ID` to the canonical Cloud UUID and `BUYER` to the buyer's
   `user_...` ID. Run from the repository root.

   ```sh
   bring_in() {
     fly ssh console --config fly.cloud.toml --pty=false -C "setpriv --reuid=krnl --regid=krnl --init-groups krnl-cloud bring-in $OP $ID $*"
   }
   bring_in hold "$BUYER"
   ```

   Check the returned slug and UUID. Complete checkout. Run `bring_in status` until access
   is active and the step is `machine`, with no review, no source and no route. The worker
   checks a hold every minute. Do not manually start a machine or edit a checkpoint.

2. Stop clients, runners, deliveries and background producers. For a standalone source, use
   its admin bearer via your private admin client to POST `{"readOnly":true}` to
   `/api/admin/fence`. Confirm `readOnly` with GET. Keep the fence up, including through
   restarts. On that source machine as the database user, with its normal environment,
   run `krnl-serve backup fenced` from this build. This makes a fresh verified copy without
   pruning. Record its exact `object` and `sha256` as `OBJECT` and `SHA`. An earlier hourly
   object is suitable only if no writes followed it. Check the fence again and stop the old
   writer. For an export, freeze the original system and verify the trusted final
   `--hosted-move` archive and its SHA-256. Keep the old system offline.

3. Choose one source. For a backup set `FROM` to the source owner's WorkOS subject. Supply
   the source database key and read-only bucket credentials to the local process from VaultOS.
   Stream one JSON object over non-interactive SSH. Use the original endpoint, bucket and
   prefix. No terminal or intermediary may echo the pipe.

   ```sh
   source_settings() {
     python3 -c 'import json, os, sys; json.dump(dict(KRNL_BLOB_BACKEND="s3", **{k:os.environ[k] for k in (
       "KRNL_DB_KEY_HEX", "KRNL_S3_ENDPOINT", "KRNL_S3_BUCKET", "KRNL_S3_PREFIX",
       "KRNL_S3_REGION", "KRNL_S3_ACCESS_KEY_ID", "KRNL_S3_SECRET_ACCESS_KEY",
       "KRNL_S3_LEGACY_BUCKET") if k in os.environ}), sys.stdout)'
   }
   source_settings | bring_in backup "$FROM" "$OBJECT" "$SHA"
   ```

   For an export, transfer the private gzip file by SFTP to a restricted scratch directory
   on the control machine. Let only `krnl` read it. Use a simple absolute path without spaces.
   Set `EMAIL` to the source owner's email and `SHA` to the lowercase archive digest.

   ```sh
   bring_in export "$EMAIL" /tmp/private/workspace.jsonl.gz "$SHA"
   ```

   If other people are listed, review the names and key holders with the owner. Only after
   approval repeat that same command with `--accept-human-access-loss` at the end. Check
   `bring_in status`. Compare the source digest, file count and row total with the expected
   inventory. Rows include kept rows, publication and product credential rows and the new
   binding, excluding discarded sign-ins and codes. Delete the transferred export and unset
   the temporary source environment. No source key is saved on the control machine.

4. Wait for step `open`, a verified backup, no review, `released: 0` and `routed: 0`.
   Check the source is still stopped. This is the last point to back out without reconciling
   new writes. Run `bring_in open "$SHA"`. Check for `complete`, `routed: 1`, a verified
   backup in `krnl-cloud ops-status` and no alerts. Make a control backup with
   `krnl-cloud ops-backup-control`. Check owner sign-in, representative history, forms,
   downloads and client access as above. The control database's `bring_in_audit` records
   the supplied operator label, time, generation, attempts, digest, acknowledgement count,
   release and actual opening. Correlate the label with SSH access records.

### Retry and undo

- If a reply is lost, check status first. Repeat the same command and digest. Staging uses
  fresh scratch on each attempt. No machine starts until a complete verified copy is recorded.
  The first accepted source digest is pinned before upload. Only that source can be retried.
  Before retrying, check storage, escrow, ownership, entitlement, image and any review. Remove abandoned `krnl-bring-in-*` scratch
  directories only after checking no operator command is running. Failed uploads may leave
  objects in the private destination bucket. Keep them under its normal retention and deletion.
- Before release, stop the staging command and leave the hold in place. For an unpaid hold
  let the reservation expire. After purchase have the owner delete the unused target through
  the dashboard and confirm removal. Check there is no live target before restarting the
  original and lifting its fence with `{"readOnly":false}`. Never release that attempt later.
- **After release, even with a lost reply**, assume new writes and jobs are possible. Stop
  clients and deliveries. Use the normal billing suspension procedure and confirm the route
  is closed, the final backup verified and the machine stopped. Keep the source fenced.
  Restore service on Cloud if possible. To leave Cloud, take the owner's encrypted export
  during retention, verify it, import into a separate private core and reconcile changes,
  keys and integrations before cutting back. A portable export strips credentials. There is
  no automatic reverse migration. Never simply unfence the stale original or roll back the
  control database to undo a move.
