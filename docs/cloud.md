# KRNL Cloud control plane

`krnl-cloud` is the account dashboard and HTTP gateway for hosted KRNL OS workspaces. Owners
sign in with WorkOS AuthKit, reserve a slug and open their provisioned Solo or Team workspaces.
Team members join by invitation, and so do guests on both plans. The owner counts towards paid
seats. Guests are free: up to 5 on Solo and 50 on Team.

## Public site

`KRNL_CLOUD_BASE_DOMAIN` is also the address of the public site. In production,
`https://krnlcloud.app/` and the signed-out page at `https://app.krnlcloud.app/` explain
the product, plans and how to get a workspace. Both hosts serve `/pricing`, `/terms`,
`/privacy`, `/refunds`, `/contact`, `/security` and `/dpa` without sign-in or JavaScript.
Both plans link to dashboard sign-up. Owners email `support@krnl.studio` for plan
or seat changes. The control plane compiles the same versioned Markdown as the hub
from `hub/src/pages/legal/` into its image.
Rebuild and deploy it when the policies change.

The apex serves public pages only. It ignores cookies and links to the dashboard for
sign-in and registration. `www.krnlcloud.app` redirects permanently to the same path
and query on the apex. Neither host routes to a workspace. Owners signed in on the
dashboard host still see their workspaces at `/`. See the
[website approval steps](cloud-deploy.md#website-approval) before enabling live payments.

The control plane allows 240 page and stylesheet requests per address in a rolling
minute across both hosts. This includes the dashboard home and invitation page. Sign-in,
sign-up and reauthentication share a separate 20 requests per minute. Desktop authorisation
has its own 20, including the form and its submission. The process keeps these counts in
memory. HTTP 429 asks the caller to retry after a minute. Health checks and Dodo webhooks
are outside these limits. Configure trusted Fly proxy addresses before launch so visitors
do not share the proxy's allowance.

## Launch terms

- Solo costs $19 per month and includes one owner seat. Team costs $25 per seat per month,
  starting at two seats. The owner counts towards that minimum. Agents and guests do
  not take seats. Solo has 5 guest places and Team 50.
- Billing is monthly. The trial is 14 days, one for each owner. `KRNL_CLOUD_TRIAL` says how it
  starts. We run it `open`: it needs no card and Dodo is not involved, see
  [Trials with no card](#trials-with-no-card). With `card`, the default when it is unset, it starts
  at checkout, needs a card, and Dodo checks eligibility.
- A failed payment can give up to seven days of grace. When it ends,
  [suspension](#suspend-and-resume) closes access for everyone. The worker makes the
  private core read-only for the final backup, then stops it. The 30 days for recovery
  or export start when the worker confirms the final stop.
- The launch region is Singapore (`sin`).

### What a trial with no card costs us

One place that is always taken costs about $6 a month. `fly.cloud.toml` opens **one** place, so that
the whole of KRNL Cloud stays at about $20 a month: about $9 for the control service, $5 for our
own workspace and $6 for the trial. The sum below is for three places, the default when the limit is
unset. It is for one month with every place always taken, at the size we provision
(`providers/fly.rs`), at the prices of December 2026.

| Part | Sum | A month |
| --- | --- | --- |
| Machines: 3 × shared-cpu-1x with 512 MB in `sin`, running all month | 3 × $4.68 | $14.04 |
| Volumes of running trials: 3 × 3 GB | 9 GB × $0.15 | $1.35 |
| Volumes of paused trials, kept 30 days: about 6.4 of them | 19.3 GB × $0.15 | $2.89 |
| Root file systems of the stopped machines (size estimated) | 6.4 × 0.25 GB × $0.15 | $0.24 |
| Volume snapshots after the free 10 GB (estimated) | | $0.15 |
| R2 storage and writes, whole backups with 24 kept, changes every 30 seconds (estimated) | | $0.20 to $0.60 |
| **Total** | | **about $18.90** |

- Fly lists the 512 MB machine at $3.69 in its cheapest region and gives only the 1 GB price for
  Singapore: $8.50, against $6.70. The $4.68 is $3.69 raised by that same 27 per cent. Check it
  against the first invoice.
- Three places turn over 30 ÷ 14 times a month, so about 6.4 trials end in the 30 days that a
  paused workspace is kept.
- A fourth place would bring the total to about $25.
- A workspace starts with a 3 GB disk. Fly adds 1 GB each time it is 80% full, up to 10 GB, with no
  restart. Each added GB costs $0.15 a month, so the largest disk costs $1.05 more than a new one. A disk
  never gets smaller.
- The limit on open trials holds the bill. The limit of two a day only stops one burst from
  taking every place at once.

**With [trials that sleep](#trials-that-sleep)** the machine costs money only while somebody uses the
workspace. This is one place, always taken, by a person who works in it for two hours a day in one
sitting. The machine then runs for 2 hours 20 minutes: the two hours, five minutes for a tab left
open and the 15 idle minutes before it sleeps.

| Part of one place | Always on | Asleep when idle |
| --- | --- | --- |
| Machine: $4.68 for a full month | $4.68 | $0.46 |
| Its root file system while asleep: 0.25 GB × $0.15 (size estimated) | | $0.03 |
| Volume of the running trial: 3 GB × $0.15 | $0.45 | $0.45 |
| Paused trials, kept 30 days: about 2.1 × (3 + 0.25) GB × $0.15 | $1.04 | $1.04 |
| Snapshots, R2 storage and writes (estimated) | $0.12 | $0.12 |
| **Total** | **about $6.30** | **about $2.10** |

- **Two places fit in $6 a month**, at about $4.20 together. Three come to about $6.30.
- The same two hours in three sittings cost about $0.13 more, for two more waits of 20 minutes. A
  place that nobody opens costs about $1.65. A place in use day and night still costs $6.30.
- Each scheduled job that wakes the machine costs about 15 minutes. One every hour, all month,
  would be about $1.20.
- Half of what is left is the 30 days we keep a paused trial, which sleep does not change.
- Fly bills a running machine by the second. It bills a suspended one only for its root file system,
  and its volume as before.

### What the Personal space of a Team seat costs us

[A Team seat can bring a Personal space](#the-personal-space-of-a-team-seat). It has no limit of places and no
end, so its cost is per seat. The sums are the ones above, for a space that sleeps when idle.

| Part of one space | Never opened | Two hours a day |
| --- | --- | --- |
| Machine | $0.00 | $0.46 |
| Its root file system while asleep | $0.04 | $0.03 |
| Volume: 3 GB × $0.15 | $0.45 | $0.45 |
| Snapshots, R2 storage and writes (estimated) | $0.12 | $0.12 |
| **A month** | **about $0.61** | **about $1.06** |

- A seat costs the team $25 a month, so this is 2 to 4 per cent of it. In use day and night it would be about
  $5.25, or 21 per cent.
- Only a person who opens theirs has one. A seat that never does costs nothing.
- When a seat ends the space is open for 30 days and its data kept for 30 more: about $1.60 in all.
- Not measured yet: the storage of an account with many files, and how often scheduled jobs wake a space nobody
  opens. Read both in the first month of a team that uses it.

Sources: [Fly pricing](https://fly.io/docs/about/pricing/) for machines, volumes ($0.15 per GB),
the root file systems of stopped and suspended machines ($0.15 per GB) and snapshots,
[Fly suspend and resume](https://fly.io/docs/reference/suspend-resume/) and
[R2 pricing](https://developers.cloudflare.com/r2/pricing/). Read in December 2026.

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
| `KRNL_WORKOS_API_KEY` | The server-side API key for AuthKit, Team organisations and memberships. |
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
A sign-in lasts until it has not been used for 30 days. When the WorkOS access token expires, access
requires a successful refresh for the same WorkOS user and session. WorkOS can end it earlier. The upgrade expires dashboard sessions
created before those WorkOS session details were stored. Sign out ends the local session and sends
the browser to WorkOS logout. The fresh sign-in check for workspace deletion uses WorkOS's signed `auth_time`. Keep the database and cookie keys when restarting the service so active
sessions remain usable.

## Workspace records

From `krnl/`, run `cargo run -p krnl-cloud --locked -- invite create owner@example.com`
with the dashboard's database path, database key and callback URL. Share the printed link
privately with the recipient. Invites expire after 14 days by default. The recipient opens
the link, signs in to WorkOS with the invited email verified, and submits the dashboard's
reservation form. A successful reservation uses the invite once.

`fly.cloud.toml` sets `KRNL_CLOUD_SIGNUP=open`. Anyone who signs in with a verified email
can reserve a workspace. Unset or `invite` requires a private link. A valid invite still
works and is still used up. The usual limits hold: 10
attempts a minute per owner, 60 a minute in all with an invite, three unpaid holds per owner, and
one free trial per owner. Attempts without an invite have their own limit of 60 a minute in all,
so open sign-up traffic never holds back someone with an invite. Open sign-up also caps unpaid
holds made without an invite at 200 at once, across all owners. Past it, the form answers "try
again in an hour", and invites still work. This bounds the slugs held, but someone with many
verified accounts can still fill it, so watch the reservations while sign-up is open. Any other
value of `KRNL_CLOUD_SIGNUP` stops the service at start.

`POST /workspaces` accepts `display_name`, `slug`, `plan` (`solo` or `team`) and `seats`.
While trials need no card it also takes `start: "trial"` with the `terms_version` and
`privacy_version` the page showed, which opens the workspace at once.
JSON callers POST with the session cookie and the dashboard's hidden `csrf_token` value in the
`X-CSRF-Token` header. They can supply an `invite` string with the secret from the link fragment
or use the invite already bound to the session. The endpoint returns a stable workspace ID
and a `pending_checkout` status. The owner can read it at `GET /workspaces/{id}/status`.

The status endpoint returns HTML to browsers that accept `text/html` and JSON by default.
A person who starts a workspace, or comes back from paying, lands on that page. While the payment
or the set-up is still to come it asks for its status every five seconds, or every minute after
ten minutes, and loads again once when that changes. It asks nothing while the tab is hidden, and
it never opens the workspace by itself.
A reservation holds a slug for one hour. An open checkout extends the hold until it settles.
The owner can choose **Cancel reservation** on the card or status page. The dashboard posts
to `/workspaces/{id}/cancel-reservation` with the session's CSRF token. This releases the slug
and any unused trial hold immediately. The cancelled card leaves the list, and so does one
that was abandoned once its slug is released. It keeps its ID, and its status page shows
`reservation_expired`. The gateway can use the unique assigned
`workspaces.slug` and desired `access_state` to decide whether a host can route. A pending
reservation lives in `slug_reservations`. Checkout must check that reservation and finalise an
assignment in one transaction before provisioning can open ingress.

Provisioning can attach resources to the immutable workspace ID, record actual progress in
`observed_state` and compare `generation` before applying changes. Billing tracks its own state in
`billing_state`. The control database keeps accounts and an audit trail for registration,
session changes and workspace reservations.

## Comp workspaces

An operator can give a verified email address one free workspace. Run these commands
as `krnl` on the dashboard machine with its usual database path and key. Leave the
dashboard running. Each grant prints its ID. Use that ID to revoke it.

```sh
krnl-cloud comp grant --email alex@example.com --plan solo --days 90
krnl-cloud comp grant --email sam@example.com --plan team --seats 4 --forever
krnl-cloud comp list
krnl-cloud comp revoke <id>
```

Choose a positive number of days from the time of the grant, or `--forever`.
Omit seats for Solo. Team needs at least two seats, including the owner. The seat
count is fixed. Contact support@krnl.studio for changes. The list shows the email,
plan, seats, UTC end or `forever`, workspace ID if used, and status. Keep it private.

Ask the owner to sign in with the verified address, reserve the exact plan and seat
count, and choose **Review checkout**. A matching reservation shows the free period
and **Start free workspace**. There is no card, payment or Dodo subscription. The
owner keeps any unused trial. A grant cannot replace an open paid checkout. If a
quote changes, the owner must review it again.

Starting the workspace records the Terms and Privacy Policy versions and acceptance
time on `comp_grants`. The same transaction assigns the slug, uses the grant once
and queues normal provisioning. The workspace has billing state `comp`.
`ops-status` and `GET /api/operator/ops` show the active count in `fleet.comp`.
For each comp, `comp_ends_at` is a Unix timestamp in seconds or null for no end.

The owner gets one email seven days before the end, or on starting if less time
remains. There is no reminder for a grant with no end. Revoking an unused grant
withdraws the offer. Expiry or revocation of a used grant closes access and starts
[normal suspension](#suspend-and-resume). After the final backup and confirmed stop,
the owner has 30 days to export the workspace or choose **Review checkout** to
start a subscription and restore access. Otherwise the worker deletes the workspace.
Revoking the old grant again leaves a later subscription alone.

## The Personal space of a Team seat

`KRNL_CLOUD_SEAT_SPACE=on` gives everyone with a seat in a paid team a Personal space of their own. `fly.cloud.toml`
has it on. Unset is `off`, and any other value stops the start. It needs billing.

**Who.** The owner, admins and members of a Team workspace that is open and paid for, also while a late payment is
in its days of grace, and in a Team we gave away. Not guests, and not a team on trial. Each person has one, and
nobody who has a Personal space already is offered another.

**Starting.** The dashboard shows it under **Your Personal space**. The person picks an address and presses **Open
your Personal space**. They need no invite to KRNL Cloud and no card, and Dodo hears nothing. The workspace has
billing state `seat`, and `seat_spaces` keeps when it began and the policy versions they accepted. A Personal space
they have on trial, or whose trial has ended, becomes the seat's by itself.

**It sleeps** after 15 minutes without use, as [trials do](#trials-that-sleep), whatever `KRNL_CLOUD_TRIAL_SLEEP`
says.

**When the seat ends**, because they left, were removed, or the team stopped paying, a worker sees it within a
minute (`billing/seat.rs`). The space is theirs and nothing in it changes. They get one email and a note on the
dashboard, and have 30 days to choose a plan or export. The first charge of a plan waits until those days are over.
After them the space is paused like a trial that ended: `seat_ended`, a final backup, and 30 more days to export or
choose a plan before it is deleted. A new seat at any time before that takes it all back, and opens a paused space
again.

**Moving the switch.** With `off` nobody is offered one. Whoever has one keeps it by the same rules.

The Terms and the Pricing page say what a seat brings, so change them with it. A test keeps the two together.

## Trials with no card

| Setting | Default | What it does |
| --- | --- | --- |
| `KRNL_CLOUD_TRIAL` | `card` (we run `open`) | `open` starts trials from the dashboard form with no card. `card` starts them at checkout |
| `KRNL_CLOUD_TRIAL_MAX_OPEN` | 3 (we run 1) | How many trials may be open at once |
| `KRNL_CLOUD_TRIAL_MAX_PER_DAY` | 2 | How many may start in one UTC day |
| `KRNL_CLOUD_TRIAL_SLEEP` | `off` | `on` lets the machine of a trial with no card [sleep while nobody uses it](#trials-that-sleep) |
| `KRNL_CLOUD_SOLO_SLEEP` | `off` (we run `on`) | `on` lets the machine of a paid Solo workspace sleep in the same way |

A bad value stops the service at start. With billing off, trials behave as `card`, because no
worker runs to set one up or to end it.

**Starting.** The owner names the workspace and presses **Start free trial**. One transaction checks
the address, the claim and both limits, assigns the slug and queues provisioning and the reminder.
A second click finds the first workspace. The workspace has billing state `open_trial`. Dodo hears
nothing. `open_trials` keeps the owner, the mailbox, the start and the policy versions accepted.

**One each.** The claim is for one owner and one verified mailbox, and it stays after the workspace
is deleted. `name+tag@` is the same mailbox as `name@`. Gmail also ignores dots, and
`googlemail.com` is `gmail.com`. Anyone who had a card trial gets no second one.

**Limits.** A trial counts as open until it ends or the owner's plan starts. At a limit the page
says when the next trial opens, and still lets the owner start with a plan charged the same day.
A limit of 0 stops new trials without naming a time. A lower limit never ends a trial that is
running. `krnl-cloud ops-status` shows both counts in `fleet.open_trials`: `open` and
`started_today`.

**Seats.** A Team trial can use up to 3 seats. The plan has every seat the owner asked for. Guest
places are the same as on the plan: 5 for Solo and 50 for Team.

**Choosing a plan during the trial.** This is an ordinary Dodo checkout. We send Dodo the days left
of the trial, rounded up, as the subscription's own trial. The first charge comes when the free
trial would have ended, never before. The checkout page gives that date before the owner pays.

**The end.** The owner gets one email three days before. At the end
[normal suspension](#suspend-and-resume) closes the workspace: `open_trial_ended`, a final backup, a
stopped machine and 30 days to export or choose a plan. A second email says it is paused and until
when we keep the data. Choosing a plan opens the same workspace with the same address and people.
That checkout has no trial, so the first charge is the same day.

**Moving the switch.** Every running trial follows its own stored state, so the switch can move
either way at any time. It only decides how the next one starts. The published Terms, Pricing and
Refunds pages must change in the same pull request as `KRNL_CLOUD_TRIAL` in `fly.cloud.toml`. A
test fails if they disagree about the card.

### Trials that sleep

With `KRNL_CLOUD_TRIAL_SLEEP=on`, the machine of a trial with no card is suspended after 15 minutes
without use and started by the next request. With `KRNL_CLOUD_SOLO_SLEEP=on`, so is the machine of a
paid Solo workspace. Pricing and the home page sell Solo as "ready whenever you or your AIs need it". They may say
"always on" only while it is off: a test fails if they disagree. Paid Teams, comp workspaces, card
trials and late payments never sleep. [The Personal space of a Team seat](#the-personal-space-of-a-team-seat) always does. The control plane does both steps (`provisioning/sleep.rs`). Fly's own autostart and
autostop stay off on every machine, so there is one machine shape, and nothing outside the control
plane can wake a workspace that is closed.

**Going to sleep.** Every five seconds the worker looks for a trial that nobody has used for 15
minutes. It asks the core for leave to sleep, over the private channel. The core refuses while an
agent run is queued or running, a job is running, or a scheduled job is due within ten minutes.
Otherwise it answers with a verified backup that holds everything written so far, which it takes
only if something changed, and the time of its next scheduled job. No backup, no sleep. The worker
checks once more that nobody came back, records the step and suspends the machine. It asks again
after another 15 minutes if the answer was no. A large workspace may need more than the 40 seconds the
worker waits for its copy. The core finishes it, so the worker asks again every minute, up to five
times. An export, an open checkout, an unfinished change to the people or a review also keeps a
trial awake. The daily check of a paid subscription neither keeps a machine awake nor wakes one, as it
asks only Dodo.

**Waking.** Any request from a person or an AI wakes it: a page, an API or MCP call, an invite link,
a webhook, a sign-in from the dashboard. Requests that arrive together start the machine once. The
gateway holds them, sends each one on once when the core answers, and never sends one twice. Whoever
opens a page sees "Waking your workspace" at once, with a light that moves over the print. It asks again
after a second, and that request is held while the page stays on the screen. If the wake takes more than
12 seconds the page says "Still waking" and asks every three seconds, and a program gets 503 with `Retry-After: 5` and the code `waking`. Nothing was sent to the core then, so
any request may be repeated. A machine that does not resume within ten seconds, or whose clock stays
more than five seconds out, gets a cold start from its volume.

**What counts as use.** Every request counts, except what timers send:

- live updates: the socket, its passes and presence. So a forgotten tab does not hold a trial awake;
- what the app asks for by timer when nobody has touched it for five minutes. The app marks these
  with `x-krnl-background`. The first touch brings everything up to date;
- the regular hello of a paired computer or an open AI session, and the live queries they ask again after
  it. A request that also asks or changes anything else counts;
- health checks. While a trial sleeps the gateway answers `/healthz` itself, with `"asleep": true`.

While a trial sleeps these get 503 with `x-krnl-asleep: 1` and `Retry-After: 60`. A long answer to a
person or an AI, such as a download or an MCP stream, counts until it ends. A paired computer
asks once a minute while the workspace sleeps, so it finds a run queued after the wake up to about a
minute later. When the workspace is gone or its plan has ended (404), it asks less and less often, down
to once in 15 minutes.

**Scheduled work.** The worker wakes the machine when the next scheduled job is due, such as an
inbox item that comes back from snooze. Jobs run once, late by the few seconds of the wake. The
core's five-minute sweeps wait until it wakes. The digest of stale issues is not made for a day on
which nobody opened the workspace.

**Changes that need it awake.** Choosing a plan, ending the trial, an export and a core upgrade all
wake it first, and none of them can cross a sleep. A trial that ends asleep is woken for its final
backup with its route already closed, then stopped as in [Suspend and resume](#suspend-and-resume).
Once a plan is chosen the machine starts. It then stays on for a Team, for the days left of a trial and while
a payment is late. A paid Solo workspace sleeps again when nobody uses it.

**A step that is lost.** `resources.sleep_step` is `moving` before Fly is asked for anything. The
worker starts whatever it finds there, so a trial can end awake by mistake but never asleep for
ever. With the setting `off`, the same worker wakes every sleeping trial and leaves it on.

A core from before this feature does not know the question and stays awake.
[Upgrade it](#upgrade-one-workspace-core) first.

## Workspace gateway

The dashboard uses `app.<base-domain>`. A tenant uses one exact `<slug>.<base-domain>` host.
The gateway opens a route when the assigned workspace slug is active and its `resources` row
has a canonical private IP and port. Write the IPv6 form as `[address]:port`. The resource
row also holds the app and machine IDs. Keep tenant listeners on private ingress.

The gateway removes incoming forwarding headers and sends its own client IP and canonical host
to the core. A Cloud core takes that client IP from `X-Original-Caller`, so each caller has their
own share of its per-address limits. The gateway streams HTTP bodies and relays WebSocket
upgrades. Admin, maintenance and internal routes, deep health probes and legacy `__path` rewrites
stay off tenant ingress. The edge proxy in front of the gateway must enforce header-read timeouts.

For each hosted core set `KRNL_AUTH_MODE=workos`. Set `KRNL_ALLOWED_HOSTS` and `KRNL_PUBLIC_ORIGIN`
to the tenant host and its HTTPS origin. Solo cores bind the owner's immutable WorkOS ID
with `KRNL_WORKOS_SUBJECT`. Team cores bind their organisation with `KRNL_WORKOS_ORG_ID` and
map the WorkOS admin role with `KRNL_WORKOS_ADMIN_ROLES=admin`. Pin `KRNL_WORKOS_JWKS_URL`
and `KRNL_WORKOS_ISSUER` to the dashboard's WorkOS client. Configure
`KRNL_WORKOS_AUDIENCE` when that client issues an audience claim, and set
`KRNL_WORKOS_ALLOWED_ORIGIN` to the exact dashboard HTTPS origin.

Before enabling Team purchases, create or verify the environment-level `admin` and `member` role slugs in WorkOS.

Opening a workspace refreshes the person's WorkOS session. For Team the dashboard requests a
token for the workspace's organisation and checks the signed `org_id` against its binding.
The browser gets a one-use handle valid for up to a minute. It posts the handle to the tenant's
`/auth/session` with credentials.
The gateway checks access and routing again and passes the WorkOS token to the private core.
The core sets the workspace's host-only session cookie. WorkOS bearer tokens enter through the
handoff. The tenant's own session token authorises its browser API calls. When the core asks the
browser to sign in again, the gateway sends it back to the dashboard, and the dashboard returns it to
the page it was on.

A workspace stays open for as long as the KRNL Cloud sign-in it was opened from. The core keeps the
session in its database, so a restart, an upgrade or a sleep signs nobody out. The gateway asks WorkOS
again when a page renews its access token and the last answer is over five minutes old. Up to
twelve hours after that answer the page does not wait for the new one. A refusal deletes the session,
closes its live connections and sends the browser to sign in. A failure to reach WorkOS ends nothing.
Signing out of KRNL Cloud also closes the workspaces opened from that sign-in.

### Team access

Open **Settings > Members > People** in KRNL OS. The owner or a workspace admin can invite
a member or a guest, revoke a pending invitation, change another person's role or
remove them. Only the owner can appoint an admin or restore an imported identity. Nobody can
change their own role or the owner. Use the same screen to pair agents. A Solo workspace has
one member, its owner, and can invite guests. Standalone cores keep their own people and room codes.

A new member can edit the workspace. To invite a guest, choose one or more projects and a
level: **View** unless you pick **Comment** or **Edit**. Folder restrictions still apply. To
change the projects or a level, choose **Projects** next to the guest in People. Archived
projects disappear until restored. Deleted projects disappear for good. A guest with no
projects left sees an empty list. A mention cannot grant access to another project.
[Guests and sharing](guests.md) says what each level gives.

Changing a member to a guest requires a project list in the same step. Making a guest
a member gives them normal workspace access and uses one paid seat. Demoting an admin
to member or making someone a guest ends their keys, agent connections, pairings and
MCP grants when the core applies the change. Guests cannot open personal History or
export data. They can connect their own AI, which reaches only what they reach. Their
windows refresh visible queries every 15 seconds instead of subscribing to workspace
changes or presence.

**The core owns a guest's level.** Its grants are the only record of which projects a guest
is in and what they may do there. Cloud owns who may sign in, the seats and the guest places.
The roster holds project IDs and levels only while an invitation or change is pending, and
the core uses a level only for a project it adds. So a level changed in the workspace is
never undone by a check, a retry or a late reply. The core checks the selection before Cloud
sends mail. It applies project grants, role and revision in one transaction.

A guest whose last project is taken away in the workspace leaves it at once: the core ends
their sessions, keys and AI connections in the same change. Cloud asks each core who its
guests are at every check, and ends the admission of anyone who is gone. That frees the place
at once when somebody opens People or shares a project, and otherwise within a minute. A guest
removed in Cloud is removed in the core.

A guest counts once however many projects they are in, and an open invitation holds a place.
Cloud counts the 5 or 50 places under the same write lock as the seats. Inviting an address
that already has an open guest invitation adds the project to it, or changes the level. It
takes no second place and sends no second email, and the reply is `{"mailed":false}`.

An owner or admin can let members share the projects they can edit (**Settings > People >
Members can share projects**, off by default). A member can then invite guests to those
projects and take back what they sent. An invitation from a member works only while that
member may still share.

For one project, `GET /api/cloud/people?project=ID` answers anyone who may share it with the
guest places, the levels this workspace takes and the open invitations:

```json
{
  "guests": { "limit": 5, "used": 2, "left": 3 },
  "levels": ["view", "comment", "edit"],
  "invitations": [
    { "id": "…", "email": "sam@example.com", "level": "comment", "expires": 1798502400, "canCancel": true }
  ]
}
```

To invite, `POST /api/cloud/people` with `{"action":"invite","role":"guest","email":…,"projects":[…],"level":…}`.
Without a level it is View. To take an invitation back, post `{"action":"remove","id":…}`.

A core from before levels can share at View only, and only on Team. A Solo workspace gains
guests once its core is [upgraded](cloud-deploy.md). Nothing else has to be done. The owner of a
Solo workspace signs in once more when they first open People, because older Solo sessions do
not say whose they are.

Each provisioned core runs one workspace. Even the owner cannot create, import or delete
a workspace inside it. Use the Cloud dashboard for workspace lifecycle changes.

One seat is reserved for the owner. Admins, members and unexpired invitations for paid roles
use one seat each. Agents and guests use none. Cloud checks and reserves the seat in one
write transaction. Revoke an unused invitation to release it or contact support@krnl.studio.
Changing a subscription would require a confirmed provider quantity change, reconciliation
with the seat count and a check against active and reserved seats before any reduction.

The tenant gateway serves `/api/cloud/people`. Managing access needs a workspace session
cookie or a verified Cloud desktop grant. The gateway checks the caller's current admission,
the route and billing state. Cloud sends a single-use link via Resend. It stores a digest
and never looks up an account to send the email. The invitation expires after seven days.

Each workspace can send 20 invitations in a rolling minute and 100 in a rolling 24 hours.
Up to 50 can be pending, including guests. Wait 15 minutes between sends to the same
address in one workspace. A failed send or revocation frees the place but still counts
towards the mail limits. Addresses must use ASCII. Letter case is ignored.

The dashboard reads the link fragment, clears it and starts AuthKit. Sign in or sign up
with the invited address. Only a verified match can consume the invitation. The dashboard
and desktop app both list joined workspaces. Only owners get billing, export and deletion
controls.

On Team, Cloud creates or checks an active WorkOS organisation membership with the `member`
role for every invitee. Solo has no organisation: its core lets in the owner and the guests
Cloud named to it, by their WorkOS ID. The owner keeps `admin`. Workspace admins and guests are KRNL OS roles.
An organisation membership on its own grants no access. Cloud also needs the matching
account in its roster and a successful private core update. The core checks the workspace
and organisation, binds the WorkOS subject and records the member and grants. A newer
change wins over a delayed retry. The dashboard then opens the workspace through the usual
organisation-bound handoff. The gateway checks the admission revision on every browser and
desktop request. Rejoining cannot revive an old session.

#### Leaving and deleting your account

In **Settings > General**, a member, admin or guest can choose **Leave**.
Confirming ends access and frees the seat or guest place. Their writing keeps their name. The owner
can invite them again. The owner of a Solo or Team workspace cannot leave or delete
their account there. Use **Export or delete** on the dashboard to delete the workspace.

Choose **Delete account**, type your email address and select **Delete account**.
Choose **Sign in again**. In your browser, check the workspace name and sign in
to KRNL Cloud. Return to the original Settings window and choose **Delete account**
again. This works in the desktop app too. Signing in alone does not request deletion.

The dashboard asks WorkOS for a fresh sign-in. It checks the signed authentication
time and the account against the admission. Only the browser session or desktop grant
that started the check can use it, once, within ten minutes of signing in. Cloud
checks and consumes that proof when it records the deadline. The private roster
request tells the core to lock the account. It carries no browser credentials.
The core refuses direct requests to schedule deletion in a provisioned workspace.

Your account in this workspace locks for seven days. Your devices disconnect and
keys, pairings and MCP grants end. Your seat stays reserved. Open the workspace
again and choose **Keep my account** to cancel.
Reconnect devices afterwards. You can also cancel from the dashboard, even if the
owner has removed you. Removal frees the seat at once. Cancelling then keeps your
account and History but does not give you access again.

At the deadline Cloud ends the admission and frees the seat. The core deletes the
account and its History. Shared writing stays under the name “Deleted user”. Neither
choice deletes your KRNL Cloud sign-in or changes access to other workspaces.

The admission records the deadline and any outstanding core change. The gateway
accepts these requests only for the signed-in person's current admission. Cancellation
and expiry take the same database write lock. The worker retries a private core change
with the same audit sequence until acknowledged. A newer change wins. A removed
person's row stays until a pending deletion is due or cancelled. It grants no access.
The worker needs an active workspace and its keys to finish. If the workspace is
offline, erasure waits until it is available. Large accounts use the usual purge batches.

#### When access ends

Once Cloud records a removal, the gateway refuses that person's workspace cookie, browser
API tokens, pending handoffs and Cloud desktop tokens. It also refuses signed uploads
that name their member ID and downloads that name their WorkOS subject. The gateway closes
streams it can link to that person. A desktop sign-in
for other workspaces stays valid. The core checks upload access again before storing bytes.

Only the private core can identify the person behind an agent key, pairing code or
MCP grant. While a self-service change awaits that core, the gateway pauses requests
that might use these credentials, including other agents in the same workspace.
Other signed-in people can still make ordinary workspace calls. A lock or removal
retires that person's realtime passes. Agent passes carry no user ID, so agents
need fresh passes. Other people's passes stay valid. The gateway also closes
streams it cannot attribute while the change is pending.

A guest keeps their project grants while their account is locked. Cancelling
restores access to the selected projects. Removal or expiry clears the grants.
Cancelling after removal does not restore access.

For an owner-initiated removal, keys and links issued to agents stop working when the
core applies the removal. A pending change returns HTTP 202. The worker retries every 15 seconds
while the workspace is active.
There is no fixed upper bound if the core or its escrow is unavailable. Single-use uploads
expire after one hour and signed downloads within ten minutes. A human realtime pass
lasts at most 90 seconds. It cannot renew itself.

On Team, Cloud normally checks the exact WorkOS membership every 30 to 45 seconds. A missing,
inactive or mismatched membership immediately stops access at the gateway. Cloud keeps the
record and seat. It removes the person only if another check still reports the absence at
least 15 minutes later and WorkOS confirms the organisation belongs to the workspace.
A successful membership check clears the absence. Open the workspace again to sign in.
A provider error cannot extend the 90-second lease from the start of the last successful
check. At expiry the gateway denies requests and closes identified streams on its next
one-second tick. Keys held only by the core remain subject to the delay above.

#### Bringing people back after a move

Before moving, check the stored emails and roles and buy enough seats for the owner, admins
and members. After the buyer opens the imported Team workspace, review **Without Cloud access**
in People. Choose **Invite back** on the original record. Check who controls that address.
The owner explicitly selects the member ID. Verification binds the new sign-in to the same
user and member, preserving authorship, role and project boundaries. Guest grants are capped
at the level of the invitation, which is View unless it says otherwise. Raise a level in
**Projects** once they are in. Where no current project grant remains, choose projects before
sending the invitation. On Solo only guests can be invited back. A workspace-wide grant does not count. An ordinary invitation cannot claim an imported user by matching their email.
Where the record has no email, the owner can supply one. Check it with the person first.
Resolve shared or incorrect addresses on the source before import. Review retained API keys
on the source too. Moving a workspace can preserve working keys held by former users. If a binding
conflicts, remove the incomplete invitation and investigate the original record before retrying.
Do not create a second person to work around it.

### Help from KRNL Studio

Visits start switched off. On KRNL Cloud, open **Settings > People > Help from KRNL Studio**.
Every member can see the permission and past visits. An owner or admin can choose **Allow a visit**.
Choose one, three or seven days, **Look only** or **Look and change**, and at least one project.
The defaults are one day, look only and no projects. **All current projects** covers the live
projects at that moment. A new project needs fresh permission.

The workspace core keeps the permission. Each permission has a separate guest named **KRNL Studio
support**. It uses no seat or guest place. Project and folder checks still apply. A guest grant can
reduce what the visitor sees, but cannot extend the permission. The core checks its own clock on
each read and write. **Stop now** ends access at once, including open visits and unused links.
A later permission never revives an earlier visit.

The visitor can read issues, pages, canvases, database details and public project chat in the
chosen projects. With permission to change things, the visitor can edit titles and the descriptions
of issues and databases. The visit has no access to direct messages, private channels, restricted
folders, About me, personal History, files, keys, devices, connections, billing, people, invitations,
exports or workspace settings. It cannot start an AI or a run.

Each link issued starts a visit, even if nobody uses it. The core records the time, the reason as
written and when access ends. It puts one item in each owner's and admin's Inbox. The list stays in
Settings after access ends. Follow **See changes in History** to see what KRNL Studio support changed.
A record's current name and link are shown only to people who can still open it.

KRNL Studio also opens the machine a workspace runs on, to update it for example. The core notices this and
lists each visit in the same place. Under **Inbox notices** an owner or admin chooses how the Inbox says so:
**Once a day** (the default, one item that counts the visits in the 24 hours after the first), **Every time** or
**Never**. The list has every visit whatever they choose. An item about a visit opens the list.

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
the person revokes it under "Signed-in apps" on the dashboard.

With the grant the app asks for a workspace token (`krnlgw1.`) for one owned or joined workspace.
It lasts ten minutes at most, never longer than the WorkOS access token sealed inside it, and only
the gateway can open it. The gateway checks the token's host, workspace, route generation and grant
and the current admission on every request, then passes the WorkOS token to the private core as
its browser handoff does. The gateway refuses a raw WorkOS bearer. The app sends a workspace
token only to the address the dashboard names for that workspace.

Desktop sign-in uses the same core as the browser. Before admitting people on an existing
Team workspace, [upgrade the core and hosted UI](cloud-deploy.md#rolling-out-team-access).
The core needs the private endpoint that applies membership and role changes.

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

### Desktop sign-in on a standalone WorkOS server

A self-hosted core with WorkOS AuthKit and a public origin is its own authorisation server.
In **Add a remote home**, enter that origin and choose **Continue**. The desktop checks
`/healthz` without credentials or redirects. Its non-cacheable `homeAuth` answer is `workos`,
`token` or `unavailable`. Older token servers omit the field. A provisioned Cloud core never
offers this flow. Its gateway and the invite routes on token servers stay separate.

1. The app opens `/device/authorize` in the system browser. It sends a random state, the S256
   challenge, a device name, its new P-256 public key and an exact
   `http://127.0.0.1:{port}/callback`. The app already holds that port. The core uses its usual
   `/auth/sign-in` and `/auth/callback` if needed. A short-lived HttpOnly cookie resumes a
   server-side request. There is no arbitrary return address.
2. The person checks the account, device and public address before approving. A device name
   is supplied by the app, so approve only a request you just started. The page refuses frames.
   Its form needs the core's exact Origin and a one-use ticket bound to the browser session.
   The form posts only to the core. Its 200 page returns to the app by an immediate refresh,
   with a link as a fallback. Chromium checks the form policy at each redirect, so this keeps
   both the identity provider and loopback address out of that policy. The app checks state
   and issuer on return, so another server cannot collect the code.
3. The code lasts two minutes. `POST /api/device/token` takes it once, with the verifier, redirect,
   approved key and proof. An intercepted code alone cannot be traded. The app keeps the resulting
   `krnlhd1.` grant and private key in the system keychain for this origin only. Once saved, the
   app shows the approving account's email. The core stores the grant's hash, public key and
   approving session reference. A pasted bearer cannot approve a device. No WorkOS refresh
   token leaves the core.
4. The home advertises `deviceProof: "v2"` on `/healthz`. The app signs the method, path
   including the query, time, credential digest and SHA-256 of the exact body bytes. This
   includes the code exchange. For one release the core also accepts v1, which omits the
   body digest. The app uses v1 with older homes that omit the field.
   If the core reports a clock error, the app retries the request once using the server's time
   only if the two clocks are within ten minutes of each other.
   TLS protects the body and proof in transit. Keep credentials and proofs out of proxy logs.
   The core limits sign-in to 60 requests per address per minute. Listing devices, signing out
   and revoking access stay available when that limit is reached.

In **Settings > General > Your desktop apps**, anyone can see their own apps and sign one out.
**Manage homes** signs out this computer. The app removes local access and keeps pending
sign-outs in the system keychain. It retries at launch and every minute while a sign-out is
pending. An offline server keeps the grant until it receives the request or the grant expires.
In **Settings > Devices**, workspace owners can
revoke their members' devices and server admins can revoke any device.
Each person can have up to 1,000 grants. A grant ends with the approving session, after
30 days idle or after 90 days in total.
During a write fence the core keeps ended session hashes in a private `.ended-sessions`
file beside the database. Keep it with the database across restarts. Lifting the fence
deletes those sessions and their grants.
Leaving or removal ends grants in the membership transaction. A device must have a successful
WorkOS check within the last five minutes. The core shares the browser session's refresh lock
and checks the organisation again when an app calls in the last minute of that window.
After a restart it checks before the first use.
A refusal ends the session. An outage gives no extension. New requests stop immediately on
local revocation. The core closes that device’s live sockets and refuses its old passes.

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
Keep “Allow Subscription Updates” in the Customer Portal off. Support handles requests
to change plans or seats by email. Changing only the Dodo product or quantity leaves it
out of step with the original checkout. Reconciliation quarantines the mismatch.
Set Dodo's retry and grace period for the launch terms. The local cap is
seven days. Checkout shows the recurring amount before tax and the estimated first
charge date if the owner qualifies for a trial. Dodo shows any amount due immediately
before the owner confirms. An owner who chooses a plan during a
[trial with no card](#trials-with-no-card) gets an explicit number of trial days instead of the
product's own.

The checkout form links the Terms and Privacy Policy. A valid POST to start or resume
checkout records both versions and the time in `checkout_acceptances`. Join `attempt_id`
to `checkout_attempts.id` for the owner and workspace. Each pair of versions keeps its
first acceptance per attempt. A form from an earlier policy version needs a new quote.
Keep the accepted text for each version. Change its version number when the wording changes.

An interrupted checkout stays on hold while the worker looks for its provider records.
If Dodo supplies neither a session ID nor a matching subscription and payment,
an operator must verify the outcome before releasing the hold. The control database's
`billing_review` table lists non-USD payments and conflicts with multiple matching
subscriptions. It also lists late charges and subscriptions for cancelled reservations under
`cancelled_reservation`. The worker keeps checking the old checkout and cancels any verified
late subscription. Use the provider references to review and refund affected charges in Dodo.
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

When it creates a workspace bucket for files and backups, the worker requests
Asia-Pacific placement with `locationHint` set to `apac`. Earlier buckets used automatic
placement. The hint does not guarantee a country or move an existing bucket. Check
`result.location` in Cloudflare's [Get Bucket](https://developers.cloudflare.com/api/r2/buckets/methods/get/)
response for the region of a particular bucket. See [R2 data location](https://developers.cloudflare.com/r2/reference/data-location/).

### When provisioning needs review

Run these on the control machine as the dashboard user. Leave the dashboard running.

```sh
krnl-cloud ops-review list
krnl-cloud ops-status
```

The list shows the workspace ID, provisioning step and both review reasons.
`ops-status` and the private `GET /api/operator/ops` route also show
`provision_review` and `lifecycle_review` per workspace. The warning includes the ID and reason.
After six failed boot checks the worker closes the job for review. Check that the core
can start and serve its private health endpoint before retrying.

Correct the cause first. For `Fly created an unexpected app`, check the app belongs to
the configured organisation. Its name and network must both be `krnl-ws-<UUID without hyphens>`.
It must have no addresses, volumes or Machines. Set `WORKSPACE_ID` to the UUID from the list.

```sh
krnl-cloud ops-review retry "$WORKSPACE_ID"
```

Retry records the reason in `provision_retry_audit`, clears the provisioning review and
queues the saved step in one transaction. The worker can recover the pending app above
without creating another one. Other unresolved creates still need proof. Check `ops-status`
for progress and a verified first backup. Retry requires an active entitlement and leaves
suspension and removal reviews alone.

### Restore one workspace

Run these as the dashboard user on the control machine. Read
[Bring a workspace back onto a new disk](cloud-rollback.md#bring-a-workspace-back-onto-a-new-disk)
before replacing a machine. The dry run reads the workspace bucket and reports the
verified object, its UTC time and its size in bytes.

```sh
krnl-cloud ops-restore-workspace "$WORKSPACE_ID" --dry-run
krnl-cloud ops-restore-workspace "$WORKSPACE_ID"
krnl-cloud ops-status
krnl-cloud ops-review list
```

Use `--backup "$OBJECT"` to choose a verified copy. A core that answers requires
`--replace-running`. This takes a final backup under the write fence and uses that copy.
The command keeps the old disk until the workspace is removed.

### Upgrade one workspace core

Follow the [core rollout and rollback procedure](cloud-rollback.md#change-an-existing-workspace).
Run these as the dashboard user on the control machine.

```sh
krnl-cloud ops-upgrade --list
krnl-cloud ops-upgrade "$WORKSPACE_ID" --dry-run
krnl-cloud ops-upgrade "$WORKSPACE_ID"
krnl-cloud ops-status
krnl-cloud ops-review list
```

The list compares recorded digests with `KRNL_CLOUD_FLY_IMAGE_DIGEST`. A dry run checks
the control records without contacting Fly or taking a backup. The command upgrades one
ready workspace. It requires active access, a healthy writable core and a new verified
backup. The whole copy is made while people still write, and what they wrote meanwhile follows
under the write fence. The Machine restarts. The command checks the core
commit and identity before lifting the fence. Repeat an interrupted command with the
same target. The unfinished `image_upgrade_audit` row holds the workspace jobs until it
finishes. The row records both digests and commits, the backup reference, times and outcome.
A sleeping trial is woken first: the command says so and stops. Repeat it a minute later.

### Suspend and resume

When verified billing no longer grants access, reconciliation closes ingress and queues
suspension for a provisioned workspace. The worker advances the route generation and
disconnects in-flight HTTP streams and WebSockets from the old generation. It fences the
private core, takes a fresh verified backup, then stops the Fly machine. Provisioned machines
have autostart disabled. A [sleeping trial](#trials-that-sleep) is started first, with its route
already closed. Once Fly confirms the stop, the worker records a 30-day retention
deadline and queues the owner's suspension email. The dashboard and the export or delete
page show that same UTC deadline even if email is disabled. The copy of a large workspace takes
minutes. The worker waits 20 seconds for it, lets other jobs go first and asks again, for about
13 minutes. The core keeps the copy it made behind the fence for whoever asks next. If the final backup fails, ingress
stays closed. The worker holds the fenced machine and its volume at the backup step for operator
review. It sets no retention deadline.

If billing recovers during retention, the worker records the resume attempt and clears the
old retention deadline and final backup reference in one transaction. It then starts the
original machine and checks its readiness and workspace identity. Before lifting the write
fence on a Team workspace, it checks the WorkOS organisation and the owner's active `admin`
membership. It repeats those checks on every retry, including after a lost reply.

If ownership needs review, ingress stays closed. The worker fences the core again, takes a
fresh verified backup and stops the machine. A new 30-day period starts only when Fly
confirms the stop. A lifecycle review blocks reopening and exports while these steps run
and until an operator clears the review.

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
expired. For a provisioned workspace, the sweep also checks the current generation's final
backup receipt and verified stop. Both must follow the last resume attempt.
Abandoned provisioning can expire without these records only if no machine was created
and there is no outstanding request to create one.
A processing renewal defers deletion for its workspace. If it settles without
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

The control plane asks each running core every five minutes how its backups and its volume are:
`GET /api/admin/vitals`, over the private provisioning channel, with the workspace's own admin
token. The core answers with three values.

- `verifiedBackupAt` is when the newest verified backup was last known to be enough, by
  itself or with the changes sent since. Every hour the core makes a new one or finds that the last
  one can stand (docs/fly.md, "Backups to R2"), and both count. The backup for a sleep, a suspension,
  an upgrade, a restore or a move holds everything by itself. **Verified** means
  that every attachment the database names is in the bucket at its full size, and that the
  uploaded copy was read back in full and matched its size and SHA-256. Only then does the core
  write the `.ok` marker beside it. An upload that fails any of these does not move the time. The
  backup is not read again later, and at least one a day is a new full copy. After a restart the
  value is empty until the next hourly check, and the recorded time stands.
- `changesSentAt` is when everything written was last known to be in a backup or sent after one. The
  core [sends what changed](fly.md#backups-to-r2) every 30 seconds. It counts from the core's start.
- `volumeUsedPct` is how full the file system with the database is.

A sleeping, closed or changing workspace is not asked, and the question neither wakes a trial nor
counts as use. A core from before this question refuses it, and then nothing is recorded. Its
`stale_verified_backup` alert goes on as before, until you [upgrade it](#upgrade-one-workspace-core).

You can also send workspace telemetry as JSON to `POST /api/operator/workspaces/{id}/telemetry`
on the same host with the operator's bearer token. Reports can include
`last_verified_backup_at`, `writer_active`, `volume_used_pct`, `cpu_seconds`,
`r2_bytes` and `observed_at`. Successful reports return 204. The control database
keeps the newest verified backup timestamp. Live fields are held in memory and
reset on restart. The server uses receipt time when `observed_at` is omitted.
A backup receipt for a workspace whose provisioning resources have yet to be
created returns 409.

The snapshot reads the control database, the last answers and process counters. It makes no
tenant requests. It reports each workspace's access, billing and observed states, image
digest, backup and pending job ages, whether it is `asleep`, and review status. Usage fields are
null until recorded. Fleet totals include active entitlements, current provisioning jobs,
suspended entitlements and workspaces needing review. HTTP counts cover 4xx and 5xx
responses and tenant 502, 503 and 504 responses, and all of today's requests. They reset on
process restart.
Healthy checkout polls age from their scheduled due time. Failed checkout polls
and pending webhooks age from the checkout or receipt time. Subscription
reconciliations age from the original due time, including during retry backoff.
Ages and Unix timestamps are in seconds.

| Alert | Condition |
| --- | --- |
| `payment_job_lag` | A healthy checkout poll is at least five minutes overdue, or other pending billing work is more than five minutes old. |
| `stale_verified_backup` | An active workspace with an active writer has gone more than two hours without a verified backup that is enough, by itself or with the changes sent since. In the absence of a writer report, ready and running workspaces are treated as active writers. With no recorded receipt, age is measured from workspace creation. A [sleeping trial](#trials-that-sleep) raises none, and the time starts again when it wakes: it sleeps only with everything in a verified backup. |
| `changes_not_sent` | A running core that sends its changes between backups has not managed to for more than 15 minutes. Its whole backups may still work, and then it makes one every hour. A core from before this raises none. |
| `volume_high` | A disk is more than 85% full. Fly makes a disk 1 GB larger at 80%, so this one did not grow or is at its 10 GB limit. |
| `operator_review_required` | The workspace has a provisioning, lifecycle or billing review. |
| `front_door_busy` | More than 50,000 requests came today (UTC), and Cloudflare's free plan passes on 100,000. Past that every workspace is out of reach until midnight. Move the [front door](cloud-deploy.md#the-front-door) to the paid plan. A restart starts the count again. |
| `control_db_backup_stale` | Operations backup is configured and the newest verified control backup is more than 30 minutes old or missing. |

Set `KRNL_CLOUD_ALERT_EMAIL` to an operator address to have these alerts emailed through Resend,
which also needs `KRNL_CLOUD_RESEND_API_KEY`. An address that is not one, or one without the Resend
key, stops the service at start. The control plane checks every minute. It sends one email when
the list of alerts changes, a reminder every 24 hours while the same list stays open, and one when
the last alert clears. Emails go at most once every 15 minutes: a change inside that time waits,
and the next email has the list as it is then, so an alert that comes and goes cannot flood the
mailbox. It records what it sent in the control database, so a restart does not send the same list
again. Live telemetry is held in memory only, so after a start it waits 15 minutes before its first
check, to let every core answer again. A workspace that has not answered by then can still add or
drop an alert. A send that Resend refuses is retried on the next check with the same idempotency
key. Each line names the alert and the workspace's slug and ID, never a name, an email address or
workspace content. Without the address nothing is emailed, and the alerts stay readable from the
route above and `ops-status`. When `ops-status` says `"live": false`, the control plane did not
answer, and what it holds in memory, such as `volume_used_pct` and `volume_high`, is missing.

### Run a support visit

Ask the customer to open the workspace and allow a visit under **Settings > People**.
In a private terminal with the usual provisioning configuration, run

```sh
krnl-cloud ops-visit "$workspace_id" --reason "Check why the launch page is missing"
```

Set `workspace_id` to the Cloud workspace UUID. Give a reason of at most 200 characters that the customer can read.
Keep secrets out of it. The command asks that workspace's core over the private provisioning channel.
If permission is missing, stopped or expired, the core refuses. There is no override. A sleeping
workspace must be opened by the customer first.

Open the printed link once in a private browser window within five minutes. Do not save the link,
redirect the output to a log, or paste it in a ticket. The code travels in the URL fragment, which
the browser removes before opening the visit. The browser sends it in a POST body. The core stores
only digests of the code and session. The tab keeps the session in memory. Refreshing or closing
the tab loses it. The usual gateway handoff would create a normal sign-in, so visits have their own
limited commands on the workspace host. The control database holds no permission or visit token.

Opening a shell with Fly SSH is separate. On a provisioned Linux core, about every ten seconds the
core looks for direct children of Fly's `hallpass` process in `/proc`. It records one entry per
observed session, with the first observation and the first time it is gone. It reads no command
lines. Members see these entries in the same list and owners and admins receive an Inbox item.
This is a best-effort record. It cannot lock the machine. A short session between samples or a
session while the core is down can go unseen. Someone with root access could avoid the record.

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

On the day, follow one of these two pages line by line. This section says why each step is there.

- [A saved workspace comes back](cloud-move-saved-workspace.md), from an export nobody is using.
- [A running workspace moves](cloud-move-server.md), from a server you run.

Hold a new reservation before checkout. Even an unused, ready workspace is too late.
The worker allocates keys, escrow, a volume and a private bucket. It waits before creating
the machine. The operator checks one frozen source in encrypted scratch, binds the Cloud
UUID and buyer, copies files and restores the new backup to check counts and hashes.

The first boot persists the fence before installing the copy. Only healthy read-only
startup allows removal of restore settings. On restart a seeded core needs matching
release and opening records to run unfenced. After operator release the worker verifies
a fresh backup and Team ownership before recording its attempt. The core checks
file hashes, records release, removes the fence and records completion before admitting
writes. Only the provisioning worker can publish the first route.

### Import states and recovery

Only listed commands are allowed. `status` reads any workspace without an audit event. Before the
hold it already shows the `buyer`, their verified `buyerEmail` and `bringIn: 0`.
Stage means `backup` or `export`. Each change records the operator, time, generation and source.

| State | Allowed commands | Audit |
| --- | --- | --- |
| New reservation | hold | held |
| Reserved or allocating | hold again for the same buyer | None |
| Empty machine slot or pinned upload | inventory, stage | Stage started, refused or staged |
| Staged and restoring | repeat the same stage | None |
| Fenced with first backup | open | released |
| Released before opening attempt | open again, freeze | freeze with new generation |
| Frozen | inspect, repair, retry-backup, thaw | Inspection and repair attempts and results, retry-backup, thaw |
| Frozen during backup retry | inspect, repair | As above |
| Opening attempt, open, adopted or suspended | None | Worker records opening and opened |
| Review or removal | None | Normal review or removal records |

A freeze must beat the opening attempt in the control transaction. A lost reply after that
point can mean writes. Use normal suspension and restore. Never lift the fence by hand.

### Access and addresses

- Verify the buyer's rights. The source owner must be the sole active owner and creator.
  Match their WorkOS subject for a backup or email for an export. Keep internal IDs and
  authorship. Bind the original owner to the buyer. Solo pins that subject. Team pins
  the organisation and checks admin membership. Only the buyer has access at first.
- **Every other human, including guests, loses interactive access on both plans.**
  Their records, roles, grants and history stay. The owner can
  [invite them back](#bringing-people-back-after-a-move), on Solo as guests only. A guest with only a
  workspace-wide grant needs a new project selection.
- Resolve pending account deletions on the source before moving. Staging refuses a
  source with a deletion on any user or a destination with existing Cloud admissions.
- Agents, API and device keys keep scopes, expiry, revocation and device name restrictions.
  **Guests holding keys may still use them.** Revoke unwanted keys first. Exported keys
  need their credentials. Scopes lose deleted projects.
- Sign in again. Old sessions, token invites, room and pairing codes, device tokens, Dev Mode
  connections and MCP authorisations expire. Dashboard invites are separate. Published
  forms keep their hashes and enabled state. Change the origin and test a submission.
- Backups keep companion records and local seals. Exports omit companion credentials.
  Cloud lacks the standalone companion keys and settings. Relink *what changed?* and *what's true?*
  and test callbacks. Defer if required services cannot work. Live run credentials and external
  connector state are outside a workspace export.
- An export has no inbox. If its owner saved the private archive too, add
  `--inbox FILE SHA256` to the `inventory`, `export`, `inspect` and `repair` commands. The review
  covers it.
- A page link that was already dead in the export stays as it was written. `deadLinks` counts them.

Use `https://<slug>.krnlcloud.app`. Host checks, sockets, cookies and OAuth grants make
redirects unsafe. Never forward requests. Keep the old domain and the old server, still fenced. Once
the new workspace is proven, POST `{"movedTo":{"url":"https://<slug>.krnlcloud.app","name":"KRNL Cloud"}}`
to its `/api/admin/move/mark`. The mark cannot be taken off. From then on the old server gives a signed-out
visitor a page with a link to the same path at the new address, and tells every app and agent where to go.
Without an old server, serve a static notice there instead. Inside the workspace, links that name the old
address open at the new one, because the workspace keeps its ID.

1. Update `url` in each `krnld` home and rename `<state>/homes/<old-host>.json` to
   `<slug>.krnlcloud.app.json`. Keep mode 0600. Check `krnld homes`. Update the older kit's
   `~/.atlas/agent.json` or `ATLAS_CONFIG` and any `ATLAS_URL` overrides. Test one runner first.
   Use `krnld pair` for rotated or withheld keys. Check the signed kit before setup or updates.
   The Cloud build does not currently request it. Never disable signature checks.
2. Add the desktop home. Authorise remote MCP again at the new `/api/mcp`. Keep the WorkOS
   dashboard callback. Register other callbacks and webhooks, check signatures and replay
   missed deliveries once. Old messages stay unchanged. Update links and reissue signed URLs.

### Operator runbook

No workspace used the old marker layout, so the first bring-in must use this version or later.
Rehearse both images at full size in isolation. Rollback needs a control plane matching
migrations 021 to 023. Allow two hydrated databases and the backup in the control machine's temporary
directory. The new core's 3 GB volume must fit two compact copies, the backup and 64 MiB spare.
`inventory` refuses a source that would not fit. [Prune and vacuum it](fly.md#reclaim-space-from-the-old-sync-log)
days before the move. That shortens the move as well.
Keep an independent backup. Disable tracing and capture. Never put source keys in arguments,
temporary files or Fly secrets.

1. Pin both images. Pause the buyer before checkout. From the repo root set `OP` to your
   operator name, `ID` to the reservation UUID, `BUYER` to the verified WorkOS `user_...`
   and `SLUG` to the agreed lower-case slug. Avoid spaces and shell metacharacters.

   ```sh
   bring_in() {
     fly ssh console --config fly.cloud.toml --pty=false -C "setpriv --reuid=krnl --regid=krnl --init-groups krnl-cloud bring-in $OP $ID $*"
   }
   bring_in hold "$BUYER"
   ```

   Check buyer, slug and UUID. Complete checkout. Wait for `bring_in status` to show
   active access at `machine` with no source, review or route. A person whose form offers **Start free
   trial** must not press it. It starts an ordinary workspace at once.

2. Drain runs and uploads. Stop clients, runners and deliveries. On a standalone source
   POST `{"readOnly":true}` to `/api/admin/fence` with private admin authentication.
   Confirm by GET. As the database user run `krnl-serve backup fenced` with its usual
   environment or keychain. It refuses `--key-hex`. Save the exact `object` and `sha256`
   as `OBJECT` and `SHA`. Recheck the fence. The source can stay up, so people can read while they
   wait. A new sign-in there is refused. For an export freeze
   the original and verify the final version 1 `--hosted-move` archive. Keep it offline.

3. For a backup set `FROM` to the source owner's WorkOS subject. Supply the database key
   and read-only bucket settings locally from VaultOS. Never echo the pipe.

   ```sh
   source_settings() {
     python3 -c 'import json, os, sys; json.dump(dict(KRNL_BLOB_BACKEND="s3", **{k:os.environ[k] for k in (
       "KRNL_DB_KEY_HEX", "KRNL_S3_ENDPOINT", "KRNL_S3_BUCKET", "KRNL_S3_PREFIX",
       "KRNL_S3_REGION", "KRNL_S3_ACCESS_KEY_ID", "KRNL_S3_SECRET_ACCESS_KEY",
       "KRNL_S3_LEGACY_BUCKET") if k in os.environ}), sys.stdout)'
   }
   source_settings | bring_in inventory backup "$BUYER" "$SLUG" "$FROM" "$OBJECT" "$SHA"
   ```

   For an export, transfer the private gzip file by SFTP to a restricted scratch directory
   on the control machine. Let only `krnl` read it. Use a simple absolute path without spaces.
   Set `EMAIL` to the source owner's email and `SHA` to the lowercase archive digest.

   ```sh
   FILE=/tmp/private/workspace.jsonl.gz
   bring_in inventory export "$BUYER" "$SLUG" "$EMAIL" "$FILE" "$SHA"
   ```

   Compare `tables`, `rows`, `files` and `fileInventorySha256` against rehearsal.
   Counts include kept rows, forms, retained keys and the new binding. They exclude
   discarded codes, grants and sign-ins. Confirm source ID, name, owner and SHA alongside
   the UUID, buyer and slug. Investigate every difference.

4. Review `loseSignIn` and key holders with the owner. Set `REVIEW` to the approved
   `reviewSha256`. Set `FLAG=--confirm` for an empty list. Otherwise use
   `FLAG=--accept-human-access-loss` only with the owner's explicit agreement. Run one command.

   ```sh
   source_settings | bring_in backup "$BUYER" "$SLUG" "$FROM" "$OBJECT" "$SHA" "$FLAG" "$REVIEW"
   bring_in export "$BUYER" "$SLUG" "$EMAIL" "$FILE" "$SHA" "$FLAG" "$REVIEW"
   ```

   Match `bring_in status` against the purchase, digests, counts and source workspace.
   Staging wakes the worker, and so do `open`, `thaw` and `retry-backup`.
   Delete the transferred archive and unset temporary source settings.

5. Require `open`, a verified backup, no review, `released: 0`, `routed: 0` and a source that is
   still fenced or stopped. Run `bring_in open "$BUYER" "$SLUG" "$SHA"`. Confirm `complete`, `routed: 1`,
   a verified backup and no alerts in `krnl-cloud ops-status`. Run `krnl-cloud ops-backup-control`.
   Test sign-in, history, forms, downloads and clients. Match `bring_in_audit` to SSH records.
   The operator label is supplied by the caller.

### Retry and undo

Check `bring_in status` after a lost reply. Match the buyer, slug, UUID and source digest.
A repeat stage must use the same approval. Once the seed is recorded it cannot be replaced.
Restore retries remove only this restore's temporary files under the volume lock. Investigate
live or unexpected files. A stopped command leaves its `krnl-bring-in-<UUID>-*` directory behind.
The next command for that workspace removes it, under the operator lock.

Add `--keep` to `inventory` to use the copy it checked for the approved run. Only the next `backup` or
`export` can use it, once, and only if the review, source, owner, buyer, slug, rows and files all match.
Otherwise it reads the source again. The copy stays in the control machine's temporary directory,
encrypted with the new workspace's key. Any other command removes it.

After the control plane restarts, its worker takes a job back when the old 90-second lease ends. A
restart in the second it asks a provider for something new leaves a review that a retry cannot clear. The
owner can delete that target. Then start again with a new hold.

**Before release**, POST `{"readOnly":false}` to the source's `/api/admin/fence`. It is the live
workspace again. Nothing can reach the copy, and it cannot open without `bring_in open`. Let an unpaid
reservation expire. For a paid purchase or a comp ask the owner to delete the unused target. That uses up
its address and the grant. Never run `open` for a source whose fence was lifted: take a new backup.

**After release**, cancellation can leave weeks of paid access. Stop clients and deliveries.
If the worker has yet to record an opening attempt, run

```sh
bring_in freeze "$BUYER" "$SLUG" "$SHA"
bring_in status
```

Require `held: 1`, your `heldBy`, a new `holdId`, a higher generation, `openingAttempted: 0`
and `routed: 0`. Set `HOLD` to that ID. The machine stays running and fenced. The hold
pauses first opening. It does not change billing or extend retention. A busy result means
the freeze did not happen. Check status immediately. If another operator owns the hold,
contact them. Never substitute their hold ID for yours.

**Once opening has been attempted**, even a missing route can mean writes. Bring-in commands
cannot stop this workspace. Use ordinary Cloud suspension and restore. Keep the old writer
offline. Confirm that the gateway blocks new connections and that the machine has stopped
after a verified final backup. Resolve either ownership review before requesting an export.
Before abandoning Cloud, import the owner's encrypted export into an isolated core and check
recent writes and downloads. Reconcile differences and replace stripped credentials before
returning to the old host. Escalate any failure before retention expires.

### Repair before first opening

Only use the approved source under your own hold. Choose the matching command.

```sh
source_settings | bring_in inspect backup "$BUYER" "$SLUG" "$FROM" "$OBJECT" "$SHA" "$HOLD"
bring_in inspect export "$BUYER" "$SLUG" "$EMAIL" "$FILE" "$SHA" "$HOLD"
```

Each damaged entry names the destination `object`, `size`, `storageId` and approved `sha256`.
Set `STORAGE_ID` and `FILE_SHA` from one entry. The fenced core must confirm the same seed,
storage row, object, size and hash. Stop if the catalogue differs. Never upload by hand.

```sh
source_settings | bring_in repair backup "$BUYER" "$SLUG" "$FROM" "$OBJECT" "$SHA" "$HOLD" "$STORAGE_ID" "$FILE_SHA"
bring_in repair export "$BUYER" "$SLUG" "$EMAIL" "$FILE" "$SHA" "$HOLD" "$STORAGE_ID" "$FILE_SHA"
```

Inspect again after each repair or lost reply. Check the audit row for the attempt, storage
ID, expected hash and result. An absent result means the command may have stopped mid-copy.
Remove transferred archives and unset source settings. With an empty damage list, run
`bring_in retry-backup "$BUYER" "$SLUG" "$SHA" "$HOLD"`. Wait for step `open`, a new
verified backup and the same hold. A slow check can finish after the worker times out.
The worker collects its receipt on retry while the same fence holds.

After agreeing to proceed, run `bring_in thaw "$BUYER" "$SLUG" "$SHA" "$HOLD"`.
Check `held: 0`. Only the provisioning worker may open the route. Repeat the checks in step 5.
To abandon an unopened frozen copy, keep the hold and follow the paid deletion steps above.
