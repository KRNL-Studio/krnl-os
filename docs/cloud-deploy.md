# Deploying the KRNL Cloud control plane

This is the plan and runbook for the first deploy of `krnl-cloud` to Fly.io. **Nothing here has
been run yet.** The control plane is not deployed, no secrets exist for it, and no DNS, WorkOS,
Dodo or Cloudflare setting has been changed. Each step below is for a person to run, in order,
with the values from VaultOS.

[docs/cloud.md](cloud.md) says what each part of the control plane does. To undo a deploy, see
[docs/cloud-rollback.md](cloud-rollback.md).

## What runs where

| Part | Built from | Where it runs |
|---|---|---|
| The control plane: dashboard on `app.krnlcloud.app`, gateway for `<slug>.krnlcloud.app`, Dodo webhook, and the billing, provisioning, lifecycle, email and backup workers | `krnl/Dockerfile.cloud`, deployed with `fly.cloud.toml` | One Fly machine in `sin`, its control database on the volume `krnl_cloud_data` |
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

1. **The Fly organisation, app and network names.** `fly.cloud.toml` has placeholders:
   `krnl-cloud` (app), `krnl-cloud-workspaces` (`KRNL_CLOUD_FLY_ORG`) and `krnl-cloud-gateway`
   (`KRNL_CLOUD_FLY_GATEWAY_NETWORK`). Change them in a commit before the first deploy.
2. **Billing from day one, or the dashboard first.** The dashboard can run with billing off. Then
   invited owners can sign in and reserve a slug, but cannot pay, and nothing is provisioned. A
   control database is pinned to the first billing mode it runs, so production must start billing
   in `live`. Test mode needs its own rehearsal app and database (see [Rehearsal](#a-rehearsal-in-test-mode)).
3. **The apex `krnlcloud.app`.** The control plane answers only `app.` and workspace hosts. The
   apex answers "Workspace not found." if pointed at it. Decide what it should be (a redirect to
   `app.`, or the marketing site) and keep it out of this deploy.
4. **Where `krnlcloud.app` DNS lives.** It is on Vercel DNS today (below). The steps work there or
   on Cloudflare (DNS only, not proxied).

## Settings

### In `fly.cloud.toml`

Not secrets. They change only in a commit.

| Name | Value | What it is for |
|---|---|---|
| `KRNL_CLOUD_BASE_DOMAIN` | `krnlcloud.app` | The dashboard is `app.<this>`, workspaces are `<slug>.<this>` |
| `KRNL_CLOUD_CALLBACK_URL` | `https://app.krnlcloud.app/auth/callback` | The WorkOS redirect URI. Registered in WorkOS exactly |
| `KRNL_CLOUD_LOGOUT_RETURN_URL` | `https://app.krnlcloud.app/` | Where WorkOS sends the browser after sign-out. Registered in WorkOS exactly |
| `KRNL_CLOUD_DB_PATH` | `/data/control.db` | The SQLCipher control database, on the volume |
| `KRNL_CLOUD_LISTEN` | `0.0.0.0:8080` | IPv4 only, so only Fly's proxy reaches the port |
| `KRNL_CLOUD_TRUSTED_FLY_PROXIES` | `172.16.0.0/12` | Peers trusted to set `Fly-Client-IP`. Confirm on the first deploy ([below](#5-check-the-proxys-address)) |
| `KRNL_CLOUD_FLY_ORG` | placeholder | The dedicated workspace organisation's slug |
| `KRNL_CLOUD_FLY_GATEWAY_NETWORK` | placeholder | The control plane app's own private network name |
| `KRNL_CLOUD_DODO_MODE` | commented out | `live` once billing is set up. Unset keeps billing and the worker off |
| `KRNL_CLOUD_RESEND_FROM` | unset | Optional sender. Defaults to `KRNL Cloud <support@krnl.studio>` |
| `KRNL_CLOUD_SIGNUP` | unset | `open` lets anyone with a verified email reserve a workspace. Unset or `invite` keeps sign-up invite-only |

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

- The dedicated workspace organisation, with billing set up. The control plane app, the core
  image app and every workspace app live in it.
- An organisation token for the worker (`KRNL_CLOUD_FLY_TOKEN`).

### DNS and TLS for `app.krnlcloud.app` and `*.krnlcloud.app`

As read from public DNS on 4 December 2026: the zone is on Vercel DNS (`ns1.vercel-dns.com`), and
`krnlcloud.app`, `app.krnlcloud.app` and any `*.krnlcloud.app` name resolve to Vercel addresses.
The CAA records allow `letsencrypt.org`, `pki.goog` and `sectigo.com`. `.app` is on the HSTS
preload list, so browsers only ever use HTTPS.

1. Remove `app.krnlcloud.app` and `*.krnlcloud.app` from any Vercel project that holds them, so
   Vercel stops answering and issuing certificates for them.
2. After the app exists, give it addresses: `fly ips allocate-v6 --config fly.cloud.toml`, and an
   IPv4 address (`fly ips allocate-v4 --shared` or a dedicated one). `fly ips list` shows them.
3. Ask Fly for both certificates:

   ```sh
   fly certs add app.krnlcloud.app --config fly.cloud.toml
   fly certs add '*.krnlcloud.app' --config fly.cloud.toml
   ```

4. Add the records each command prints: an `A` and an `AAAA` record for `app` and for `*`, both to
   the app's addresses, and for the wildcard the `_acme-challenge` `CNAME` that Fly uses to prove
   control of the domain. If the zone moves to Cloudflare, set every record to DNS only.
5. Keep `letsencrypt.org` in the CAA records. `fly certs show '*.krnlcloud.app' --config fly.cloud.toml`
   says when each certificate is issued.

### WorkOS

- A production environment with AuthKit on and email verification required.
- The redirect URI `https://app.krnlcloud.app/auth/callback` and the sign-out redirect
  `https://app.krnlcloud.app/`, registered exactly.
- An environment-level role with the slug `admin`, before Team purchases open.
- The client ID, the issuer from the discovery document, and an API key (above).

### Dodo Payments (live)

As [docs/cloud.md](cloud.md#billing-in-test-mode) sets out:

- Two monthly USD products, Solo ($19) and Team ($25 a seat), each with a 14-day trial, and
  "Start the trial without a card" unchecked.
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

- A Fly app in the workspace organisation that only holds the core image, for example
  `krnl-cloud-core`. It never runs machines. [Step 8](#8-turn-on-billing-and-provisioning) pushes to it.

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
fly deploy --config fly.cloud.toml --ha=false --build-arg KRNL_BUILD_COMMIT=$(git rev-parse HEAD)
fly status --config fly.cloud.toml
fly logs --config fly.cloud.toml --no-tail
```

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

Follow [DNS and TLS](#dns-and-tls-for-appkrnlcloudapp-and-krnlcloudapp). Then, from any machine:

```sh
node krnl/tools/cloud-smoke.mjs --commit $(git rev-parse HEAD)
```

Every check passes. The script makes only anonymous public requests: health, the signed-out
dashboard, the hand-over to WorkOS, the operator route without a token, a random unreserved
workspace host and the HTTP to HTTPS redirect.

### 5. Check the proxy's address

`KRNL_CLOUD_TRUSTED_FLY_PROXIES` must cover the address Fly's proxy connects from, or every
workspace core sees the proxy as the caller and its per-address limits apply to all callers
together. A wrong range is safe (the header is ignored) but costly. With a browser tab open on the
dashboard:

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

Operator commands run on the machine, which already has the database settings in its
environment. Run them as the `krnl` user, so no file on the volume ends up owned by root:

```sh
fly ssh console --config fly.cloud.toml -C 'setpriv --reuid=krnl --regid=krnl --init-groups krnl-cloud invite create <owner email>'
```

Send the printed link privately. Open it, sign in with WorkOS and check the dashboard shows the
reservation form. With billing off, a reservation stays at `pending_checkout`.

### 7. Control database backups

Stage the operations bucket secrets, deploy again, then:

```sh
fly ssh console --config fly.cloud.toml -C 'setpriv --reuid=krnl --regid=krnl --init-groups krnl-cloud ops-status'
fly ssh console --config fly.cloud.toml -C 'setpriv --reuid=krnl --regid=krnl --init-groups krnl-cloud ops-restore-drill'
```

`ops-status` shows a verified backup within 15 minutes, and the drill reports a passing
integrity check and the row counts.
Then call `GET https://app.krnlcloud.app/api/operator/ops` with the operator token and check that
no alert is raised.

### 8. Turn on billing and provisioning

Only after every prerequisite above is in place, and the escrow canary drill has passed.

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

   To push from your own machine instead, `--build-only` never touches the pilot, whose
   `fly.toml` supplies only the build settings here:

   ```sh
   fly deploy --config fly.toml --app krnl-cloud-core --build-only --push \
     --image-label core-$(git rev-parse --short HEAD) --build-arg KRNL_BUILD_COMMIT=$(git rev-parse HEAD)
   ```

   Record the pushed digest as `registry.fly.io/krnl-cloud-core@sha256:<digest>`. If flyctl does
   not print it, `fly auth docker` and then
   `docker buildx imagetools inspect registry.fly.io/krnl-cloud-core:core-<short sha>` show it.
2. Stage the billing, escrow and provisioning secrets, including `KRNL_CLOUD_FLY_IMAGE_DIGEST`.
3. Uncomment `KRNL_CLOUD_DODO_MODE = "live"` in `fly.cloud.toml`, commit, and deploy. A missing or
   partial group stops the start and names it.
4. Run the smoke check again, and check `ops-status` for `payment_job_lag`.
5. The first purchase is a real one, by Rohit, on an invite. Watch the workspace go from
   `provisioning` to `ready`, open it, and check `ops-status` records its first verified backup.

### 9. Afterwards

- Note the deploy, the image reference (`fly releases --config fly.cloud.toml --image`) and the
  core image digest in the ops log.
- Add `https://app.krnlcloud.app/healthz` to uptime monitoring.

## A rehearsal in test mode

To rehearse billing and provisioning without live charges, run a second control plane with its
own Fly organisation, app, volume and control database, a base domain such as
`rehearsal.krnlcloud.app` (dashboard `app.rehearsal.krnlcloud.app`, its own wildcard
certificate), a WorkOS staging environment, `KRNL_CLOUD_DODO_MODE=test` with the `_TEST_` secrets,
and its own escrow, operations and R2 credentials. Copy `fly.cloud.toml` to an untracked file,
change those names, and deploy with `--config` naming the copy. Tear it down afterwards.
