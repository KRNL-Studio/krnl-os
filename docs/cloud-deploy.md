# Deploying the KRNL Cloud control plane

This is the runbook for deploying `krnl-cloud` to Fly.io. Steps 1 to 7 of the first deploy ran on
19 December 2026: the dashboard is live on `app.krnlcloud.app` with billing off, and control
database backups run. Step 8, billing and provisioning, has not run: it waits for Dodo Payments
to finish verifying the account. Values come from VaultOS.

[docs/cloud.md](cloud.md) says what each part of the control plane does. To undo a deploy, see
[docs/cloud-rollback.md](cloud-rollback.md).

## What runs where

| Part | Built from | Where it runs |
|---|---|---|
| The control plane: public site on `krnlcloud.app`, dashboard on `app.krnlcloud.app`, gateway for `<slug>.krnlcloud.app`, Dodo webhook, and the billing, provisioning, lifecycle, email and backup workers | `krnl/Dockerfile.cloud`, deployed with `fly.cloud.toml` | One Fly machine in `sin`, its control database on the volume `krnl_cloud_data` |
| Each workspace's core | `krnl/Dockerfile.serve`, pushed once as an image the worker names by digest | One Fly app per workspace, created by the worker |
| The pilot at `next.os.krnl.studio` | `krnl/Dockerfile.serve`, deployed with `fly.toml` | `krnl-os-next`. Unrelated. Leave it alone |

`fly deploy` with no `--config` reads `fly.toml` and deploys the **pilot**. Every control plane
command below names `--config fly.cloud.toml`.

The control plane and the workspaces live in one dedicated Fly organisation, not the one the
pilot uses. The worker refuses the `personal` organisation. The worker gives each workspace a
private Flycast address on the control plane's own private network (the "gateway network"), so
the control plane app must be created on that network.

The control database has one writer, so run one machine. If that machine stops, the dashboard
and every workspace host stop answering. The workspace cores keep running and keep backing up.

## Decisions to make first

1. **The Fly organisation, app and network names.** Decided on 19 December 2026: the organisation
   is `krnl-cloud` (`KRNL_CLOUD_FLY_ORG`), the app is `krnl-cloud` and its private network is
   `krnl-cloud-gateway` (`KRNL_CLOUD_FLY_GATEWAY_NETWORK`). `fly.cloud.toml` holds all three.
2. **Billing from day one, or the dashboard first.** The dashboard can run with billing off. Then
   owners can sign in and reserve a slug, but cannot pay, and nothing is provisioned. A
   control database is pinned to the first billing mode it runs, so production must start billing
   in `live`. Test mode needs its own rehearsal app and database (see [Rehearsal](#a-rehearsal-in-test-mode)).
3. **Where `krnlcloud.app` DNS lives.** On Cloudflare's free plan, which
   [the front door](#the-front-door) needs. The other steps work on any DNS.

## Settings

### In `fly.cloud.toml`

Not secrets. They change only in a commit.

| Name | Value | What it is for |
|---|---|---|
| `KRNL_CLOUD_BASE_DOMAIN` | `krnlcloud.app` | The site is on this domain. `www` redirects to it. The dashboard is `app.<this>`, workspaces are `<slug>.<this>` |
| `KRNL_CLOUD_CALLBACK_URL` | `https://app.krnlcloud.app/auth/callback` | The WorkOS redirect URI. Registered in WorkOS exactly |
| `KRNL_CLOUD_LOGOUT_RETURN_URL` | `https://app.krnlcloud.app/` | Where WorkOS sends the browser after sign-out. Registered in WorkOS exactly |
| `KRNL_CLOUD_DB_PATH` | `/data/control.db` | The SQLCipher control database, on the volume |
| `KRNL_CLOUD_LISTEN` | `0.0.0.0:8080` | IPv4 only, so only Fly's proxy reaches the port |
| `KRNL_CLOUD_TRUSTED_FLY_PROXIES` | `172.16.0.0/12` | Peers trusted to set `Fly-Client-IP`. Confirmed on the first deploy: the proxy connected from `172.16.x` and `172.19.x` ([below](#5-check-the-proxys-address)) |
| `KRNL_CLOUD_FLY_ORG` | `krnl-cloud` | The dedicated workspace organisation's slug |
| `KRNL_CLOUD_FLY_GATEWAY_NETWORK` | `krnl-cloud-gateway` | The control plane app's own private network name |
| `KRNL_CLOUD_DODO_MODE` | `live` | Billing and the worker are on. Commented out keeps both off |
| `KRNL_CLOUD_RESEND_FROM` | unset | Optional sender. Defaults to `KRNL Cloud <support@krnl.studio>` |
| `KRNL_CLOUD_SIGNUP` | `open` | Anyone with a verified email can reserve a workspace. Unset or `invite` requires a private link |
| `KRNL_CLOUD_TRIAL` | `open` | Unset or `card` starts a trial at checkout. `open` starts it from the form with no card ([below](#trials-with-no-card)) |
| `KRNL_CLOUD_TRIAL_MAX_OPEN` | `1` | Trials with no card open at once. Unset means 3 |
| `KRNL_CLOUD_TRIAL_MAX_PER_DAY` | unset | Trials with no card started in one UTC day. Unset means 2 |
| `KRNL_CLOUD_TRIAL_SLEEP` | unset | Unset or `off` keeps every trial on. `on` lets a trial with no card sleep while nobody uses it. [Check it on one trial](#trials-that-sleep) first. Any other value stops the start |
| `KRNL_CLOUD_SOLO_SLEEP` | unset | Unset or `off` keeps every paid Solo workspace on. `on` lets it sleep while nobody uses it, as a trial does. Change "always on" on Pricing and the home page first. Any other value stops the start |
| `KRNL_CLOUD_SEAT_SPACE` | unset | Unset or `off` offers nothing. `on` gives everyone with a seat in a paid team [a Personal space](cloud.md#the-personal-space-of-a-team-seat). Any other value stops the start |

The image sets `KRNL_CLOUD_DB_PATH` and `KRNL_CLOUD_LISTEN` to the same values.

### Secrets

Set with `fly secrets set --config fly.cloud.toml`, never in a file or a commit. Generate random
values on a trusted machine, put them in VaultOS first, then set them from there. Some of these
are not secret (the WorkOS client ID, the image digest), but they are per environment and change
without a commit, so they are kept with the secrets.

**Always**

| Name | What it is for | Where the value comes from |
|---|---|---|
| `KRNL_CLOUD_DB_KEY_HEX` | The control database's SQLCipher key. Backups open only with it. Never change it | 32 random bytes in hex (`openssl rand -hex 32`), into VaultOS before the first start |
| `KRNL_CLOUD_COOKIE_KEY_HEX` | Session digests, CSRF and refresh-token encryption. Changing it signs everyone out | A different 32 random bytes in hex, into VaultOS |
| `KRNL_CLOUD_WORKOS_CLIENT_ID` | The dashboard's WorkOS client | WorkOS dashboard, production environment, client ID |
| `KRNL_CLOUD_WORKOS_ISSUER` | The exact issuer the dashboard pins | `issuer` in `https://api.workos.com/user_management/<client ID>/.well-known/openid-configuration`, exactly, including any trailing slash |
| `KRNL_WORKOS_API_KEY` | Server-side AuthKit calls, Team organisations and memberships | WorkOS dashboard, production environment, API key |

**Recommended**

| Name | What it is for | Where the value comes from |
|---|---|---|
| `KRNL_CLOUD_OPERATOR_TOKEN` | Bearer token for `/api/operator/ops` and telemetry. Without it those answer 404 | A random token (`openssl rand -hex 32`), into VaultOS |
| `KRNL_CLOUD_RESEND_API_KEY` | Customer email. Without it, notices queue | Resend, after verifying the sending domain `krnl.studio` |
| `KRNL_CLOUD_ALERT_EMAIL` | Where operator alerts are emailed (needs the Resend key, or the start fails). Without it, alerts are only readable from `/api/operator/ops` | The operator's own address |

**The front door** (both or neither)

| Name | What it is for | Where the value comes from |
|---|---|---|
| `KRNL_CLOUD_DOOR_KEY` | What the front door's worker shows with each request. At least 32 characters | `set-up.mjs` makes it and gives it to both ends ([the front door](#the-front-door)) |
| `KRNL_CLOUD_DOOR_TUNNEL_TOKEN` | Lets this machine open the tunnel | The same script |

**Control database backups** (off when none of the seven `KRNL_CLOUD_OPS_` names below is set. Setting any one of them, even an optional one, turns backups on and then needs the four required ones, or the start stops)

| Name | What it is for | Where the value comes from |
|---|---|---|
| `KRNL_CLOUD_OPS_S3_ENDPOINT` | The operations bucket's S3 origin | `https://<account id>.r2.cloudflarestorage.com` |
| `KRNL_CLOUD_OPS_S3_BUCKET` | Snapshots every 15 minutes, 96 kept | The dedicated operations bucket (not the escrow bucket: the start refuses that) |
| `KRNL_CLOUD_OPS_S3_ACCESS_KEY_ID`, `KRNL_CLOUD_OPS_S3_SECRET_ACCESS_KEY` | Access to that bucket only | An R2 API token: Object Read & Write, that bucket only |
| `KRNL_CLOUD_OPS_S3_REGION`, `KRNL_CLOUD_OPS_S3_PREFIX` | Optional | Defaults `auto` and the bucket root |
| `KRNL_CLOUD_OPS_BACKUP_INTERVAL_SECS` | Optional, for tests only. Seconds between snapshots, 1 to 86400 | Leave it unset in production: the default is 900 (15 minutes) |

**Billing** (with `KRNL_CLOUD_DODO_MODE=live`; test mode reads the same names with `_TEST_`)

| Name | What it is for | Where the value comes from |
|---|---|---|
| `KRNL_CLOUD_DODO_LIVE_BASE_URL` | Dodo's API origin. The start checks it matches the mode | `https://live.dodopayments.com/` |
| `KRNL_CLOUD_DODO_LIVE_API_KEY` | Checkout, portal and reconciliation | Dodo dashboard, live mode, API key |
| `KRNL_CLOUD_DODO_LIVE_WEBHOOK_SECRET` | Verifies `POST /webhooks/dodo` | Dodo dashboard, the webhook endpoint's signing secret |
| `KRNL_CLOUD_DODO_LIVE_SOLO_PRODUCT_ID`, `KRNL_CLOUD_DODO_LIVE_TEAM_PRODUCT_ID` | The two plans. Must differ | Dodo dashboard, the two products' IDs |

**Workspace key escrow** (all six or none; the worker runs only with billing and escrow both set)

| Name | What it is for | Where the value comes from |
|---|---|---|
| `KRNL_CLOUD_ESCROW_KEY` | The worker's copy of each workspace's keys | 32 random bytes in hex, into VaultOS. Keep it for good |
| `KRNL_CLOUD_ESCROW_RECOVERY_PUBLIC_KEY` | The offline recovery copy | `krnl-cloud escrow-public-key` on an offline machine, from the private key in VaultOS ([docs/cloud.md](cloud.md#offline-recovery)) |
| `KRNL_CLOUD_ESCROW_S3_ENDPOINT` | The escrow bucket's S3 origin | `https://<account id>.r2.cloudflarestorage.com` |
| `KRNL_CLOUD_ESCROW_S3_BUCKET` | Write-once escrow records | The dedicated escrow bucket |
| `KRNL_CLOUD_ESCROW_S3_ACCESS_KEY_ID`, `KRNL_CLOUD_ESCROW_S3_SECRET_ACCESS_KEY` | Access to that bucket only | An R2 API token: Object Read & Write, that bucket only |
| `KRNL_CLOUD_ESCROW_S3_REGION` | Optional | Defaults to `auto` |

**Provisioning** (required once billing and escrow are both set; missing values stop the start)

| Name | What it is for | Where the value comes from |
|---|---|---|
| `KRNL_CLOUD_FLY_TOKEN` | Creates and removes workspace apps, volumes, addresses and machines | `fly tokens create org <workspace org>`, into VaultOS |
| `KRNL_CLOUD_FLY_IMAGE_DIGEST` | The core image new workspaces get, as `registry.fly.io/<image app>@sha256:<digest>` | The digest of the pushed core image ([step 8](#8-turn-on-billing-and-provisioning)) |
| `KRNL_CLOUD_CLOUDFLARE_ACCOUNT_ID` | The account that holds the workspace buckets | Cloudflare dashboard |
| `KRNL_CLOUD_CLOUDFLARE_TOKEN` | Creates each workspace's R2 bucket and its bucket-scoped token, and removes them on deletion | A Cloudflare API token with R2 storage write and Account API Tokens write on that account |
| `KRNL_CLOUD_WORKOS_AUDIENCE` | Optional. Only when the WorkOS client issues an `aud` claim; passed to the cores | The `aud` value in a WorkOS access token for this client |

The worker writes each workspace core's own secrets (database key, admin token, R2 credentials) to
that workspace's Fly app and to escrow. Nobody sets those by hand.

## Prerequisites

### Fly

- The dedicated workspace organisation, `krnl-cloud`, with billing set up. The control plane app,
  the core image app (`krnl-cloud-core`) and every workspace app live in it.
- An organisation token for the worker (`KRNL_CLOUD_FLY_TOKEN`).

### DNS and TLS

The zone is on Cloudflare (`nile.ns.cloudflare.com`, `stella.ns.cloudflare.com`) since 23 December
2026. Vercel is only the registrar. `app.krnlcloud.app` and `*.krnlcloud.app` point at the Fly app,
and both certificates are issued. No Vercel project holds
the domain. The public site, dashboard and workspaces share the control plane's Fly addresses.
The wildcard certificate covers `www.krnlcloud.app`. The apex needs its own certificate.
Browsers require HTTPS for `.app` domains.

1. Check the zone for conflicting records or Vercel project bindings. Keep the existing
   dashboard and workspace records if they already point to the control plane.
2. Check `fly ips list --config fly.cloud.toml`. For a new app, allocate missing addresses
   with `fly ips allocate-v6 --config fly.cloud.toml` and
   `fly ips allocate-v4 --shared --config fly.cloud.toml`.
3. Add any missing certificates on the control plane app.

   ```sh
   fly certs add krnlcloud.app --config fly.cloud.toml
   fly certs add app.krnlcloud.app --config fly.cloud.toml
   fly certs add '*.krnlcloud.app' --config fly.cloud.toml
   ```

4. Set `A` and `AAAA` records for `@` (the apex), `www`, `app` and `*` to the app's
   IPv4 and IPv6 addresses. Follow Fly's validation instructions, including the
   `_acme-challenge` CNAME for the wildcard. Keep `letsencrypt.org` in CAA.
   On Cloudflare use DNS only for these records.
5. Check each name with `fly certs show <name> --config fly.cloud.toml` (quote the wildcard).
   Check HTTPS on the apex, dashboard and `www` before submitting the site for approval.

### The front door

Some networks take a long way round to Fly. From one in India an answer took 300 ms, by way of
Sydney, for a machine in Singapore. Cloudflare Pages has addresses that lead to a city near the
visitor, and any Cloudflare machine answers for any name on our zone. So every name on krnlcloud.app
points at the address of an empty Pages project, and a worker answers there:

```
visitor → a Cloudflare machine near them → the worker (krnl/tools/cloud-door)
        → way-in.krnlcloud.app, a tunnel → cloudflared, on the control plane's machine
        → 127.0.0.1:8081 (src/door.rs)
```

A new workspace is on the front door from its first second: nothing is added for it. The worker uses
Fly's address, for 30 seconds at a time, when the tunnel does not answer. Cloudflare keeps copies of
the app's own files under `/assets/` and of nothing else.

To set it up, with `wrangler` and `fly` signed in:

1. Make the Pages project once, for its address:
   `npx wrangler pages project create krnl-cloud-door --production-branch main`.
2. `node krnl/tools/cloud-door/set-up.mjs <Cloudflare account id>` makes the tunnel and gives both
   ends their secrets. Add the record that it prints.
3. Deploy the control plane, then the worker: `npx wrangler deploy` in `krnl/tools/cloud-door`.
4. Try it before anyone uses it. `dig +short krnl-cloud-door.pages.dev` gives its address, and
   `curl -si --resolve app.krnlcloud.app:443:<that address> https://app.krnlcloud.app/healthz` must
   carry `x-krnl-door: 1`.
5. Point the names there: a `CNAME` to `krnl-cloud-door.pages.dev` for `*` and one for
   `krnlcloud.app`, both DNS only. Proxied, they would go the long way again. Delete the `AAAA` record
   first and then change the `A` record's type, so that a name always has an address.
6. In the zone's security settings, turn off **Email Address Obfuscation**: it rewrites every address
   in our pages to `[email protected]`, and our content policy blocks the script that puts it back.
   Turn off **Browser Integrity Check** and leave **Bot fight mode** off: AIs and scripts are callers
   like any other.

After a release the machines near a person have none of the new files, so each page's first opening is
slow. `node krnl/tools/cloud-door/warm.mjs https://<workspace>.krnlcloud.app` asks for all of them
once. Every host shares them, so one is enough. It helps the people near where it is run.

To take everything off the front door, turn the two records back into `A` and `AAAA` with Fly's
addresses. Fly answers for every name, only slower. To take one name off, give it `A` and `AAAA`
records of its own. `set-up.mjs` run again changes the key. Deploy the control plane straight after
it: until both ends have the new key, every name answers 404.

Cloudflare's free plan passes on 100,000 requests a day over all names, with 100 MB for a request's body
(the app's own limit for a file). A live connection counts as one request. Past 100,000 every name
answers with an error until midnight UTC. The `front_door_busy` alert comes at half of that
([alerts](cloud.md)): move to the paid plan then.

### The outside check

A worker on Cloudflare's free plan, `krnl/tools/cloud-watch`, asks the dashboard, krnlcloud.app, our own
workspace and os.krnl.studio every two minutes. When one is down for three checks in a row, it mails
support@krnl.studio, and once more when it is back. It runs outside Fly, so it still works when all of
KRNL Cloud does not. What is wrong inside KRNL Cloud is told by `KRNL_CLOUD_ALERT_EMAIL` instead.

To set it up, in that folder with `wrangler` signed in: `npx wrangler deploy`, then
`npx wrangler secret put KRNL_CLOUD_RESEND_API_KEY` with the key the control plane has.

`.github/workflows/uptime.yml` checks too and keeps an issue labelled `outage` open, but GitHub starts it
only every few hours.

### WorkOS

- A production environment with AuthKit on and email verification required.
- The redirect URI `https://app.krnlcloud.app/auth/callback` and the sign-out redirect
  `https://app.krnlcloud.app/`, registered exactly.
- Environment roles `admin` for the owner and `member` for all other Team users. Enable
  AuthKit sign-up as well as sign-in with verified email. The server key must be able to
  list, create, read and delete organisation memberships. It must also read the bound
  organisation and its external ID (the workspace UUID). Workspace roles are local to KRNL OS.
  No extra role, callback, invitation template or webhook is required.
- The client ID, the issuer from the discovery document, and an API key (above).

### Rolling out Team access

1. Back up the control database. Update the core image and hosted UI on existing Team
   workspaces before enabling the new dashboard. Both browser and desktop access depend on
   the core applying the current role. Keep the private provisioning listener,
   workspace ID, organisation binding, admin token and escrow in place. The worker uses
   the private `/api/admin/cloud-person` route. Never expose it on public ingress.
2. Keep the provisioning worker running. Check the WorkOS permissions above and allow
   capacity for a membership check every 30 to 45 seconds per joined person. A provider
   outage longer than the 90-second confirmation window interrupts access for invitees.
   Recovery retries automatically. A missing membership stops access immediately. Cloud checks
   again for at least 15 minutes and verifies the organisation before removing the record.
   If many people show as checking, check the WorkOS environment and organisation binding.
   Investigate changes stuck on updating or removing. Until the core applies a removal,
   device keys and MCP grants may still work. See [when access ends](cloud.md#when-access-ends).
3. Set `KRNL_CLOUD_RESEND_API_KEY` and verify the sending domain. Turn off link rewriting
   for invitation mail so the fragment survives. Invitations send immediately. A failed
   send releases the reservation. If delivery is uncertain, revoke the pending link.
   Wait 15 minutes from the previous send before inviting that address again.
4. Start the dashboard. It applies `017-people.sql` before `018-checkout-acceptance.sql`.
   Existing Team browser and desktop sessions may need to reopen the workspace.
   `027-guest-levels.sql` adds the levels and who sent an invitation. Existing people keep
   what they have. Deploy the dashboard before the cores: it works with older ones, which
   share at View on Team and have no guests on Solo until they are upgraded.
   Check both a member and a guest from
   **Settings > Members > People**. For a move follow [the readmission steps](cloud.md#bringing-people-back-after-a-move).

### Dodo Payments (live)

As [docs/cloud.md](cloud.md#billing-in-test-mode) sets out:

- Two monthly USD products, KRNL Cloud Solo ($19) and KRNL Cloud Team ($25 a seat, at least
  two seats). Give each a 14-day trial and leave "Start the trial without a card" unchecked.
- "Prevent Trial Misuse" on, Adaptive Currency off, "Allow Subscription Updates" in the Customer
  Portal off, and retries and grace at most seven days.
- A webhook endpoint `https://app.krnlcloud.app/webhooks/dodo` and its signing secret.
- A checkout with a non-US billing address charges USD, checked before paid sign-up opens.

### The escrow bucket

- A dedicated private R2 bucket, used for nothing else, with no lifecycle expiry and a bucket lock
  rule so records cannot be deleted or overwritten.
- An API token with Object Read & Write on that bucket only.
- The worker key and the offline recovery key pair (private key in VaultOS, only the public key on
  the server).
- Before the first customer, the canary drill in [docs/cloud.md](cloud.md#offline-recovery)
  passes, and the bucket's contents have a separate encrypted backup.

### The operations bucket

- A second dedicated private R2 bucket for control database snapshots, with a lifecycle rule that
  aborts abandoned multipart uploads.
- An API token with list, read, write and delete on that bucket only.

### R2 for workspaces

- The Cloudflare account ID and the account API token above. The worker creates one private bucket
  and one bucket-scoped token per workspace, and refuses a bucket that is public.

### The core image

- A Fly app in the workspace organisation that only holds the core image: `krnl-cloud-core`. It
  never runs machines. [Step 8](#8-turn-on-billing-and-provisioning) pushes to it.

## First deploy

Run from the repository root, on the commit to deploy, with `flyctl` signed in to the workspace
organisation. Check that the "Cloud image" CI job passed on that commit (run it from Actions if
the commit did not trigger it): it builds the image, starts it and runs the smoke check against it.

### 1. Create the app and its volume

```sh
fly apps create <app> --org <workspace org> --network <gateway network>
fly volumes create krnl_cloud_data --config fly.cloud.toml --region sin --size 1
```

The names must match `app`, `KRNL_CLOUD_FLY_ORG` and `KRNL_CLOUD_FLY_GATEWAY_NETWORK` in
`fly.cloud.toml`. Fly snapshots the volume daily. That is a second line of defence. The
operations bucket is the backup.

### 2. Stage the secrets for the dashboard

```sh
fly secrets import --config fly.cloud.toml --stage < /secure/cloud-dashboard.env
```

The file holds the five "always" secrets and the operator token, from VaultOS, on encrypted
storage. Delete it afterwards. Do not type values on the command line, where they stay in shell
history.

### 3. Deploy one machine

The control plane does not make an empty control database on its own. Without its database the
machine starts but holds: the log says "there is no control database at /data/control.db, so
krnl-cloud is not running", and the health check fails. So a machine started on a fresh or
unmounted volume never serves an empty control plane, and an operator can still reach it to
restore one. On the first start only, tell it this is a new database:

```sh
fly secrets set --config fly.cloud.toml --stage KRNL_CLOUD_INIT=1
IMAGE=$(node krnl/tools/cloud-image.mjs cloud --host <ssh name>)
fly deploy --config fly.cloud.toml --ha=false --image "$IMAGE"
fly status --config fly.cloud.toml
fly logs --config fly.cloud.toml --no-tail
```

The second line builds the image from the commit you are on, on a machine of our own with Docker,
and pushes it to Fly. It changes nothing that is running. If it fails, stop there: customers stay on
the version they have. Always deploy a finished image with `--image`. Without it, `fly deploy`
builds on Fly's remote builder, which has 4 GB of memory. The build no longer fits there, and it
hangs instead of failing.

The log says `KRNL Cloud listening on 0.0.0.0:8080`, and `fly status` shows the `/healthz` check
passing. A configuration error stops the start with a message naming the setting.

Then take the setting off at once. This restarts the machine, which now finds its database:

```sh
fly secrets unset --config fly.cloud.toml KRNL_CLOUD_INIT
fly status --config fly.cloud.toml
```

Never leave it set. A machine that later starts on the wrong volume with it set would make a new,
empty database there.

The ops counters count health answers like any other request. The Fly check sends the dashboard
Host header, so a failing check adds to `server_errors` only. A check that reaches `/healthz` on a
bare IP address counts as workspace traffic, so its 503s also add to `route_failures`. Point any
other monitor at `https://app.krnlcloud.app/healthz`, not at the machine's address.

### 4. DNS and certificates

Follow [DNS and TLS](#dns-and-tls). Then, from any machine:

```sh
node krnl/tools/cloud-smoke.mjs --commit $(git rev-parse HEAD)
```

Every check passes. The script makes only anonymous public requests: health, the signed-out
dashboard, the hand-over to WorkOS, the operator route without a token, a random unreserved
workspace host and the HTTP to HTTPS redirect.

#### Website approval

Before enabling live payments, add **both** `krnlcloud.app` and `app.krnlcloud.app` in
Dodo Payments for website approval. Each needs its own review. From a signed-out browser
check that both HTTPS home pages explain what KRNL Cloud sells, how to sign up for
each plan and when and where the workspace opens. Follow both sign-up links to the
dashboard. Check that
`https://www.krnlcloud.app/pricing` redirects permanently to `https://krnlcloud.app/pricing`.

Follow the footer on each host. Reviewers must be able to read the monthly USD prices,
seat minimum, trial and card requirement, tax and merchant of record, Terms of Service,
Privacy Policy, refund and cancellation instructions, and contact details without
signing in. Pages are signed KRNL Studio: never print the owner's name or address. Check the published policies against the service,
match the brand, product and prices to the Dodo account, and confirm someone monitors
`support@krnl.studio`. Wait for approval of both domains before taking live payments.

### 5. Check the proxy's address

`KRNL_CLOUD_TRUSTED_FLY_PROXIES` must cover the address Fly's proxy connects from.
Only then do the control plane and workspace limits use the single IP in `Fly-Client-IP`.
If that header is missing, invalid or repeated, the control plane counts those requests
together. Outside the trusted ranges it ignores the header and uses the TCP peer. If
the range misses the proxy, all visitors through it share its allowance.

With a browser tab open on the dashboard, check the peer addresses.

```sh
fly ssh console --config fly.cloud.toml -C 'cat /proc/net/tcp' > /secure/tcp.txt
node -e 'for (const l of require("fs").readFileSync(process.argv[1], "utf8").split("\n").slice(1)) {
  const [, local, remote] = l.trim().split(/\s+/); if (!local?.endsWith(":1F90")) continue;
  const h = remote.split(":")[0]; console.log(h.match(/../g).reverse().map((b) => parseInt(b, 16)).join("."));
}' /secure/tcp.txt
```

The addresses printed are the peers on port 8080 (`0.0.0.0` is the listener itself). If they fall outside `172.16.0.0/12`, set
`KRNL_CLOUD_TRUSTED_FLY_PROXIES` to the narrowest range that holds them (never a catch-all, which
the control plane refuses) and deploy again.

### 6. The first sign-in

Choose a plan on either public site. Sign up with a verified email in WorkOS and
check that the dashboard shows the reservation form. With billing off, a reservation
stays at `pending_checkout`. Both plans use the same billing switch. Check the two
product IDs, the WorkOS roles and the provisioning settings before enabling billing.

### 7. Control database backups

Stage the operations bucket secrets, deploy again, then:

```sh
fly ssh console --config fly.cloud.toml -C 'setpriv --reuid=krnl --regid=krnl --init-groups krnl-cloud ops-status'
fly ssh console --config fly.cloud.toml -C 'setpriv --reuid=krnl --regid=krnl --init-groups krnl-cloud ops-restore-drill'
```

For [comp workspaces](cloud.md#comp-workspaces), use the same command prefix with `krnl-cloud comp grant`, `krnl-cloud comp list` or `krnl-cloud comp revoke`.

`ops-status` shows a verified backup within 15 minutes, and the drill reports a passing
integrity check and the row counts. `ops-status` asks the running control plane, and says `"live": true`.
When that does not answer, it reads the database and says `"live": false`: request counts, disk use and the
alerts that need them are then missing.
Then call `GET https://app.krnlcloud.app/api/operator/ops` with the operator token and check that
no alert is raised.

### 8. Turn on billing and provisioning

Complete the prerequisites, [website approval](#website-approval) and escrow canary drill first.

1. Push the core image without deploying anything. The usual way is the **Publish the Cloud
   core image** workflow (`.github/workflows/krnl-cloud-core-publish.yml`): start it from `main`
   in Actions. It builds `krnl/Dockerfile.serve` on a self-hosted guest, pushes it as
   `registry.fly.io/krnl-cloud-core:core-<short sha>`, reads it back, and prints the digest
   reference in the run's summary. It needs a deploy token for the `krnl-cloud-core` app only
   (`fly tokens create deploy --app krnl-cloud-core`), saved as the `FLY_API_TOKEN` secret of the
   repository's `krnl-cloud-core` environment. Without it the run stops before it builds.
   Before saving the secret, set the environment's deployment branches to `main` only and add a
   required reviewer (Settings, Environments, `krnl-cloud-core`). The workflow's own check for
   `main` does not protect the token: a run uses the workflow file from the branch it is started
   on, so anyone who can push a branch could start a changed copy there.

   To push it by hand instead, build it on a machine of our own with Docker:

   ```sh
   node krnl/tools/cloud-image.mjs core --host <ssh name>
   ```

   It deploys nothing. It prints the reference to record,
   `registry.fly.io/krnl-cloud-core@sha256:<digest>`.
2. Stage the billing, escrow and provisioning secrets, including `KRNL_CLOUD_FLY_IMAGE_DIGEST`.
3. Uncomment `KRNL_CLOUD_DODO_MODE = "live"` in `fly.cloud.toml`, commit, and deploy. A missing or
   partial group stops the start and names it.
4. Run the smoke check again, and check `ops-status` for `payment_job_lag`.
5. The first purchase is a real one, by the owner. Watch the workspace go from
   `provisioning` to `ready`, open it, and check `ops-status` records its first verified backup.

#### When provisioning needs review

Use the same console prefix and user as in step 7. Leave the dashboard running.
Set `WORKSPACE_ID` to the UUID shown by the list command.

```sh
krnl-cloud ops-review list
krnl-cloud ops-review retry "$WORKSPACE_ID"
krnl-cloud ops-status
```

Read `provision_review` and `lifecycle_review` in the list, `ops-status` or the private
`GET /api/operator/ops` response. [Check the cause](cloud.md#when-provisioning-needs-review)
before running retry. It queues the saved provisioning step and records an audit row.
It cannot clear a suspension or removal review. Check for a verified first backup after retry.

#### Trials with no card

`fly.cloud.toml` starts trials with no card and opens one place at a time. The Terms, Pricing and
Refunds pages, `noCardTrial` in `hub/src/pages/landing/live.ts` and the switch go together: a test
fails if the policies and the switch disagree.

After the first deploy with the switch on `open`, start one trial with a test address. Check that it
reaches `ready`, and that `krnl-cloud ops-status` counts it in `fleet.open_trials`.

- To open more places, raise `KRNL_CLOUD_TRIAL_MAX_OPEN`. Each one costs about $6 a month, or about
  $2 once [trials sleep](#trials-that-sleep) ([the sum](cloud.md#what-a-trial-with-no-card-costs-us)).
- To stop new trials, set it to `"0"` and deploy.
- To go back to card trials, put the old text back in the same pull request as the switch. Checkout
  records the version it showed, so give the pages new version numbers.

Trials that are running go on to their own end either way.

#### Trials that sleep

[What it does](cloud.md#trials-that-sleep). The tests run against a double of Fly, so watch one real
trial sleep and wake before you leave it on. It takes about an hour, most of it waiting.

**Before.** Run `krnl-cloud ops-backup-control`, as the release adds migration 029. Publish the core
image from the same commit, set `KRNL_CLOUD_FLY_IMAGE_DIGEST` and deploy the control plane
([the steps](cloud-rollback.md#change-an-existing-workspace)). Nothing sleeps yet. Take a trial of
your own: start one, or upgrade one with `ops-upgrade`. An older core never sleeps.

**Turn it on.** Set `KRNL_CLOUD_TRIAL_SLEEP = "on"` under `[env]` in `fly.cloud.toml`, commit and
deploy. Set `WORKSPACE_ID` to the trial's UUID and `HOST` to its address, such as
`acme.krnlcloud.app`. Then:

```sh
APP="krnl-ws-$(echo "$WORKSPACE_ID" | tr -d -)"
cloud_ops() {
  fly ssh console --config fly.cloud.toml -C "setpriv --reuid=krnl --regid=krnl --init-groups krnl-cloud $*"
}
trial() {
  cloud_ops ops-status | sed -n '/^{/,$p' | jq --arg id "$WORKSPACE_ID" \
    '.workspaces[] | select(.workspace_id == $id) | {asleep, last_verified_backup_at, needs_review}'
  fly machine list --app "$APP"
  curl -s "https://$HOST/healthz"; echo; date +%s
}
```

None of these three wakes a trial or counts as use.

| Do this | What you should see in `trial` |
|---|---|
| Open the trial and write an issue | `"asleep": false`, the machine `started`, and `now` in the health answer within 5 seconds of `date` |
| Close every tab and app on it. Wait 16 minutes | `"asleep": true`, a `last_verified_backup_at` from after your issue, no review, the machine `suspended`, and `"asleep":true` in the health answer. The control plane's log says "a trial nobody was using went to sleep" |
| Look again ten minutes later | The same. Nothing woke it |
| Open it from the dashboard and time it | It opens within a few seconds and your issue is there. `"asleep": false`, the machine `started`, `now` within 5 seconds of `date`. `fly machine status <machine id> --app "$APP"` lists one `start` after the `suspend` |
| Snooze an inbox item for 45 minutes, close the tab and wait | Asleep after 16 minutes, awake by itself at the time you chose, and asleep again about 16 minutes later |
| Leave a tab open and do not touch it for 25 minutes | Asleep. Then move the pointer over it: it wakes, and the page is up to date in about ten seconds |
| `curl -si "https://$HOST/api/mcp" -X POST -d '{}'` while it sleeps | An answer from the core (401), after the time of the wake. Or 503 with `Retry-After: 5`, and 401 when you repeat it |

Write down how long the wakes took. If the log says "a workspace did not resume in time, so it gets
a cold start" each time, sleep still works but a wake takes ten seconds longer: tell the developers.
Then look at a paid or comp workspace the same way. It must stay `started`.

**Go back.** Set `KRNL_CLOUD_TRIAL_SLEEP` to `"off"`, commit and deploy. The worker starts every
sleeping trial within about a minute. Check that `cloud_ops ops-status` shows no `"asleep": true`.
If one stays asleep, start it by hand with `fly machine start <machine id> --app "$APP"`. Its next
request puts the record right. Never do that to a workspace that is closed.

### 9. Afterwards

- Note the deploy, the image reference (`fly releases --config fly.cloud.toml --image`) and the
  core image digest in the ops log.
- The outside check (above) mails the operator if the dashboard, the site or our own workspace stays down.
  A release is over before its third check, so a mail means that something is wrong.

## A rehearsal in test mode

To rehearse billing and provisioning without live charges, run a second control plane with its
own Fly organisation, app, volume and control database, a base domain such as
`rehearsal.krnlcloud.app` (dashboard `app.rehearsal.krnlcloud.app`, its own wildcard
certificate), a WorkOS staging environment, `KRNL_CLOUD_DODO_MODE=test` with the `_TEST_` secrets,
and its own escrow, operations and R2 credentials. Copy `fly.cloud.toml` to an untracked file,
change those names, and deploy with `--config` naming the copy. Tear it down afterwards.
