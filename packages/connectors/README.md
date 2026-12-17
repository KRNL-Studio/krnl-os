# @krnl/connectors

The KRNL OS connector sidecar (MIT). It is one process per workspace, outside `krnl-serve`. It pulls
billing and spend data from providers into the workspace's burn-tracker databases and raises burn
alerts in `#burn-alerts`. A connector that crashes, hangs or leaks takes down only this process,
never the workspace.

- `@krnl/connectors/sdk` is the contract a connector is written against. It has no runtime
  dependencies and imports nothing.
- `@krnl/connectors` is the runtime: the vault, the cache, the scheduler, the webhook server and
  the `krnl-connectors` CLI.

It needs Node 22.13 or later, for the built-in `node:sqlite`. There are no native modules.

## Writing a connector

```ts
import { defineConnector } from '@krnl/connectors/sdk';

export default defineConnector<{ account: string }>({
  id: 'acme-cloud',
  secrets: ['token'],          // ctx.secret() returns only these
  hosts: ['api.acme.example'], // ctx.fetch() reaches only these, over HTTPS
  config: (input) => ({ account: String((input as { account: string }).account) }),
  streams: {
    usage: {
      every: '6h',
      async sync(ctx) {
        const res = await ctx.fetch(`https://api.acme.example/usage/${ctx.config.account}`, {
          headers: { authorization: `Bearer ${await ctx.secret('token')}` },
        });
        const { days } = (await res.json()) as { days: { day: string; usd: number }[] };
        await ctx.rows('expenses').upsert(days.map((d) => ({ key: `led:acme:${ctx.config.account}:${d.day}`, Date: d.day, Amount: d.usd })));
        ctx.cursor.set({ through: days.at(-1)?.day });
      },
    },
  },
});
```

The runtime guarantees:

- **Writes are idempotent.** Rows upsert on their `key`, which is stored in the `Sync key` column,
  in batches of up to 500. Each alert is posted with its key as `post`'s `dedupe_key`, which
  krnl-serve records with the message in the same write: a repeat for the same caller and channel
  answers `{ id, deduped: true }` and posts nothing. The sidecar checks its own record in `state.db`
  first, and always sends an alert to the same channel, so a retry after a 5xx, a lost answer, a
  crash or a lost `state.db` never posts twice. Replaying a run never duplicates anything.
- **Updates are compare-and-set.** An update that names an `expect` (Gmail's update of a Fixed
  Subscriptions row) sends it with the edit, by property id and with a select's choice id, and
  krnl-serve checks it in the same write. A row that changed meanwhile answers `conflict` and
  nothing is written; Gmail reads the row again and decides again, at most twice in all, then skips
  it and logs it. A precondition krnl-serve refuses (`bad_request` or `forbidden`: a property it
  cannot compare) is logged as an error and skipped, never retried.
- **The burn tracker is bound by its ids.** `burn-tracker@v4` (the sidecar's one template slug,
  `BURN_TRACKER_TEMPLATE`) makes Expenses, Fixed Subscriptions and Metered Infra with every column
  the connectors write, and over a `burn-tracker@v1`, `v2` or `v3` workspace it upgrades it in
  place. v3 is v2 with the gauge that shows a breach in red; v4 is v3 with no invented cash in the bank. Each target
  is bound by its database's template `ref`, and each column by the template's property id
  (`TEMPLATE_PROPERTY_IDS`), so a database or column a person renamed is still found, and read back
  under the name connectors use. A fresh install binds and syncs with no schema change. Only a
  workspace a person edited is squared again: a column a connector writes that a database lacks is
  added with `db_property_add` (typed from its values: number, checkbox, a `YYYY-MM-DD` date, else
  text), and a target database that is gone is found by name in the project (`db_list`) or made
  there (`db_create`); both are found before they are made, so neither is made twice. A configured
  project that does not exist yet is made, and so is `#burn-alerts` (`channel_add`); with no
  project, alerts go to the workspace's `#general`. Alert text has every `@` defused, so no vendor
  or row name can mention anyone (or start an agent's run).
- **Cursors commit last.** `ctx.cursor.set()` is staged in memory. It commits to `state.db`, together
  with the run's success, only after every upsert and alert the run started has been acknowledged
  (a `db_rows_add` acknowledgement must account for every row, `added` + `updated`). If anything
  fails, or the run was aborted, the old cursor stays and the next run replays the same work.
  `ctx.cursor.checkpoint()` is the exception: it is written at once, for write-ahead notes that must
  survive a failed run.
- **People's columns stay theirs.** `Decision`, `Owner` and `Hard cap` are dropped from anything a
  connector writes, by name in any case and by the property ids `db_schema` reports. If the schema
  cannot be read, nothing is written. The schema is read again after 60s and after any failed write.
- **Secrets stay in.** Every secret the vault holds is scrubbed from log lines, from stored and
  thrown errors, from cursors and spooled payloads, and from every request body sent to
  `krnl-serve`. Structured data is scrubbed field by field before it is serialized, so numbers are
  never touched. Matching covers the raw value, percent-encoding and hex in either case, JSON escapes
  (including `\uXXXX`), and base64. Webhook event ids and alert keys are stored only as SHA-256
  hashes.
- **The network is narrow.** `ctx.fetch` reaches HTTPS on port 443 of its declared hosts only (a
  host may be declared with another port). Every address a name resolves to must be public, and the
  default transport checks the addresses it actually connects to. A cross-origin redirect is refused
  while the request carries credentials or a body (judged before a 301/302/303 turns it into a GET),
  and every redirect drops credential headers. The transport uses direct agents of its own, so no
  proxy from the environment sits between the check and the socket. Each attempt has its own
  timeout, which covers reading the whole body (at most 10 MiB) before the response is handed back:
  a stalled or truncated body is retried like any other failed attempt.

### Webhook handlers

A connector's `webhooks` map endpoint ids to handlers: `verify(req, secret)` checks the signature
over `req.rawBody` (in constant time; `false` answers 401), `eventId(req)` names the delivery so a
redelivery is a duplicate, and `handle(event, ctx)` processes it later from the spool. Two optional
hooks:

- `payload(req)` chooses what is spooled (by default, the parsed JSON body). A sender whose events
  carry personal data keeps only the fields it needs, so the rest never reaches `state.db`.
- `nudge: '<stream>'` runs that stream of the same connector once the event was handled — for a
  webhook that only says "something changed". The nudge is durable: it is recorded in `state.db`
  (`pending_nudges`) in the same transaction that marks the event processed, so neither a crash nor
  a shutdown loses it. It waits while the stream backs off after failures, or was attempted less
  than a minute ago, and runs on a later pass of the event loop. It is claimed atomically, so the
  daemon and `events replay` never both run it, and it is cleared only by a successful run that
  started after it was requested. Each request bumps the nudge's `generation`. The claim returns
  the generation it saw, and finishing deletes the nudge only if the generation is unchanged.
  Otherwise it releases the claim, so a second nudge in the same millisecond, from another
  `state.db` connection, still runs.

## Built-in connectors

| id            | what it does                                                                                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github`      | GitHub's enhanced billing usage, every 6h: a daily ledger in `expenses` and a monthly row in `metered` with the MTD spend and the EOM projection. During the first 3 days of a month it also fetches the previous month, for usage that arrives late, and so does a sidecar that was offline past day 3. A charge corrected back to $0 is written as 0. Secret: `pat`. |
| `webhooks`    | Spend webhooks into `metered`. The `vercel-spend` preset handles Vercel spend management: the signed body's `id` identifies a delivery, its `createdAt` orders it, and a budget scope (`budgetId`, `projectId`, `scope`) gets a row of its own. The `generic` preset takes a configured signature header, algorithm, encoding and prefix, and dot-paths into the payload. One secret per endpoint. |
| `gmail`       | Receipts and invoices from billing senders, read-only (`gmail.readonly`), every 30m and on wake. Incremental from Gmail's `historyId`, falling back to a search when it expires, with a resumable backlog. Parsed with no model: a parser per known vendor (Vercel, GitHub, Stripe-hosted receipts, Anthropic, OpenAI, Supabase, Cloudflare, AWS), then a scored generic parser. Only paid receipts and issued refunds count. A receipt from a trusted vendor (its own verified domain, or a sender you bind) that matches a Fixed Subscriptions row lands in `expenses` and updates that row by its id. Anything else becomes an alert. See [Gmail](#gmail). Secrets: `client_id`, `client_secret`, `refresh_token`. |
| `calendar`    | Renewals from Fixed Subscriptions as all-day events in a calendar of their own ("KRNL Renewals"), every 6h and on wake. It syncs one way and never writes KRNL OS databases (check-ins and health alerts still go through the sidecar's standard channel). Its scopes are exactly `calendar.app.created` and `calendar.calendarlist.readonly`, so it can only change calendars it made. See [Google Calendar](#google-calendar). Secrets: `client_id`, `client_secret`, `refresh_token`. |
| `stripe`      | Stripe's own fees, from your balance transactions, every 6h and on wake: a daily ledger in `expenses` and a monthly row in `metered` with the MTD spend and the EOM projection. It handles zero- and three-decimal currencies (UGX is two-decimal in Stripe's API) and converts them into one base currency, rounded to that currency's precision. A malformed transaction fails the run before anything is written. It uses GitHub's late-window, rollover and $0-correction rules. An optional signed webhook nudges a poll. See [Stripe](#stripe). Secrets: `api_key` (a restricted `rk_…` key), plus `webhook_secret` when a webhook is configured. |
| `burn-alerts` | A daily run, and again on wake. It warns about renewals due within 3 days and about spend spikes on completed days (more than twice the trailing 7-day mean, and above a floor). It also checks each metered row's MTD and projected spend against that row's own `Hard cap`, and all spend against the total monthly cap (default ₹3,00,000), alerting at 80% and 100%. Amounts are converted to one currency (`usdToInrRate`, `rates`) before they are summed. |

## Running it

```sh
export KRNL_CONNECTORS_KEY_FILE=/etc/krnl/connectors.key   # or CREDENTIALS_DIRECTORY, or KRNL_CONNECTORS_KEY_HEX
krnl-connectors link --workspace ws_123 --url https://os.example.com --owner rohit < workspace-key.txt
krnl-connectors secret set github pat --workspace ws_123     # the value is read from stdin, never argv
krnl-connectors oauth google --scopes gmail,calendar --client-file client_secret.json --workspace ws_123   # one sign-in per connector
krnl-connectors sync --once --workspace ws_123
krnl-connectors run --workspace ws_123
```

The config is checked strictly. A connector's settings go under `"connectors"`, and its own
options under `"config"`: `{ "connectors": { "github": { "enabled": true, "config": { "owner":
"acme", "usdToInrRate": 84 } } } }`. A top-level key the sidecar does not know (such as `"github"`
written at the top level) is refused with a message saying where it goes, and so is a connector
whose config would not load: `link` fails, and `sync --once` exits 1 naming each connector that did
not load. The GitHub connector needs `usdToInrRate` (GitHub bills in US dollars and the ledger is in
INR), unless `currency` is `"USD"`.

### In the KRNL OS desktop app

The desktop app runs the sidecar for you once a connector is set up in Settings, Connectors. It uses
Node 22.13 or later if the computer has it. If not, the first time a connector is turned on it
downloads one pinned Node release from nodejs.org into `<dataDir>/node/`, checks it against the
SHA-256 pinned in the app (`krnl-desktop` `src/connectors/node_download.rs`) and keeps only the `node`
program. Settings shows the download's progress, and says why if it fails (no connection, a
mismatched file) with a Try again button. It starts `krnl-connectors host --data-dir <dir>` as a child process
(`src/host.ts`), restarts it with backoff if it stops, and stops it with the app. Everything comes
from the app on stdin, as one JSON line: the vault's master key, the workspace key the app mints for
it (scoped to one project), a per-launch admin token, and each connector's config and secrets. The
app keeps all of these in the OS keychain. The sidecar copies the secrets into its vault, encrypted
under that master key, and answers the app on `127.0.0.1` only. When stdin closes (the app quit or
crashed), the sidecar stops. `POST /admin/sync[?connector=id]` (with the admin token) is "Sync now".

Each workspace keeps its files in `<dataDir>/connectors/<workspaceId>/` (directory `0700`, files
`0600`):

- `vault.json` holds the secrets. Writes take an OS-level lock (`vault.lock.db`), so the CLI and the
  admin listener never lose each other's updates. The operating system releases it if its holder
  dies, and a live holder is never evicted. Symlinks are refused, on every directory below the data
  directory too, and the master key is zeroed after use. Each
  entry is encrypted with AES-256-GCM under
  `HKDF-SHA256(masterKey, salt = workspaceId, info = "krnl-connectors-vault-v1")`. The AAD
  `${workspaceId}\0${connector}/${name}` stops an entry from decrypting after it is copied to another
  workspace or renamed to another secret.
- `state.db` holds cursors, stream health, the webhook spool and the keys of alerts already posted.
  It holds no secrets. An upgrade migrates it in place, in one transaction, and never drops a
  spooled delivery, a cursor or a posted alert. If you delete it, the next sync replays
  idempotently (each alert is sent again with its `dedupe_key`, and krnl-serve answers with the
  message it already has), but webhook deliveries still waiting in the spool are lost.
- `config.json` holds the KRNL URL, the owner and the configuration of each connector. The workspace
  key itself is kept in the vault.

The scheduler ticks every 30s against the wall clock. After a sleep, each overdue stream runs once,
however many periods it missed, after a random wake delay of 5–15s. Failures back off with jitter,
up to an hour between attempts, and a failure to bind the target databases counts too (a binding
is only kept once every target, `expenses`, `metered` and `subscriptions`, has a database). After 3
failures in a row, a `health:<connector>:<day>` alert is posted. A stream never runs twice at once,
whether a tick, `sync --once` or a webhook started it. If the clock moves backward, timestamps left
in the future are pulled back, so work is not held up until the clock catches up.

`POST /hooks/:endpointId` rejects a body over 256 KiB before buffering it (`webhook.maxBodyBytes`
can lower that, to no less than 1 KiB). It checks the HMAC over the raw bytes in constant time, and
answers `401` to a bad signature without storing anything. Each event is spooled once, by
`(endpoint, event id)`, with `synchronous=FULL`, so a `200` is durable. The id is the sender's
delivery id where there is one; otherwise it is a hash of the body, scoped to the month the event
was received. A worker of its own then processes the spool. Each event is claimed atomically before
it runs (a 15-minute lease that expires if its worker dies), so the daemon and `events replay` never
run the same delivery twice, and a slow worker cannot overwrite another's result. Failed events back off up to an hour,
and after 10 attempts they are marked failed. Failed events show in `status` and can be requeued
with `krnl-connectors events replay`. A handler's `ctx.now` is the time the event was received, so
spend lands in the month it belongs to. An older event never overwrites newer spend in the same
row, whichever endpoint it came through. Shutdown aborts every network wait, binding and check-ins
included.

The admin listener is bound to `127.0.0.1` only. It refuses anything with an `Origin` header,
`Forwarded` / `X-Forwarded-*` headers, or a Host that is not loopback. Headers are never silently
truncated: a request with more than 64 headers (100 on the webhook listener) gets a `431`. `GET /admin/status` returns
health, the webhook spool and secret names, never their values. Writes need `Authorization: Bearer
<token>`, using the token in `admin.token` (0600, generated once). The writes are
`POST /admin/events/replay`, `POST /admin/sync[?connector=id]` (starts every stream, or one
connector's, once in the background and answers `202`) and, if `admin.secretsWrite` is on,
`PUT /admin/secrets/:connector/:name`, which takes a secret write-only.

## Google OAuth (gmail, calendar)

The Google connectors use an OAuth client you bring yourself, so no third party ever holds a token
to your mailbox.

1. In Google Cloud, create a project. Enable the **Gmail API** and/or the **Google Calendar API**.
   Under **APIs & Services → Credentials**, create an **OAuth client ID** of type **Desktop app**
   and download its JSON.
2. On the **OAuth consent screen**, add yourself as a user. **Then set the publishing status to
   "In production".** In "Testing", Google expires refresh tokens after 7 days, and the connectors
   stop with `invalid_grant` until you sign in again. For an app you use yourself, "In production"
   does not need Google's verification. You will see an "unverified app" screen once, at sign-in.
3. Sign in:

   ```sh
   krnl-connectors oauth google --scopes gmail,calendar --client-file ~/Downloads/client_secret_XXXX.json --workspace ws_123
   ```

   This runs one sign-in per connector named, each asking for that connector's scope alone
   (`gmail.readonly` for gmail; `calendar.app.created` plus `calendar.calendarlist.readonly` for
   calendar, which needs the list scope to find a calendar whose create response was lost), so
   neither token can do the other's job. For each, it prints a Google consent URL. Open it, allow access, and the browser
   comes back to a one-time listener on `127.0.0.1`. The CLI stores `client_id`, `client_secret`
   and `refresh_token` for that connector in one vault write. Relinking with a client that has no
   secret removes the stale `client_secret`. Without `--client-file`, it uses a client already
   stored with `secret set gmail client_id` (and `client_secret`).

The sign-in uses PKCE (S256) and a random `state`, which is compared in constant time. The listener
binds `127.0.0.1` on a random port. It accepts only `GET /callback` (the raw path exactly, plus a
query) with a single `Host: 127.0.0.1:<port>` header. It refuses a request with too many headers
(431), enforces header and request timeouts, and answers with fixed HTML that never echoes the
query. The flow settles on the response's `finish` event, for success and for a denial alike. A
`close` before the response finished is a premature disconnect, and the sign-in fails. The
listener closes as soon as the callback's response is flushed, before the code is exchanged, and
however the flow ends. A browser opener that hangs cannot keep it open: the timeout and the abort
race it. The code is exchanged at `oauth2.googleapis.com` through the same egress-checked fetch
connectors use. The scope Google granted is checked then, and on every refresh. A narrower grant,
or one that includes any scope not asked for, fails closed.

During syncs, access tokens are refreshed through `ctx.fetch`, so they get the allowlist, address
pinning, byte cap and scrubbing. They are cached in memory only, per connector, scope set and
credential, against the monotonic clock. The client id, client secret and refresh token are read in
one vault snapshot (`getMany`), so a relink running at the same time never mixes old and new values, and refreshed 60s before they expire. Concurrent callers
share one refresh. An API `401` drops the cached token and retries once. Google's error text is
never quoted: only its error code is kept. Set `useClientSecret: false` for a client that has no
secret.

### Gmail

```json
{
  "gmail": {
    "config": {
      "senders": ["billing@zoho.com"],
      "vendors": {
        "hetzner": { "name": "Hetzner", "domains": ["hetzner.com"] },
        "linear": { "name": "Linear", "senders": ["invoice+statements+acct_1abc@stripe.com"] }
      },
      "aliases": { "aws": ["Amazon Web Services"] },
      "minConfidence": 0.7
    }
  }
}
```

- **What it reads.** It reads mail from `senders` (added to the built-in list of Tier A domains,
  together with every sender bound in `vendors`; `replaceSenders: true` replaces the built-in
  list). It reads a message only when the topmost Authentication-Results header is Gmail's own:
  its authserv-id must be exactly `mx.google.com`, never a prefix such as
  `mx.google.com.evil.com`. The header is tokenized one character at a time. Comments (nested,
  with `\)` escapes) are dropped, and a quoted string is one value, so its `;` never starts a
  result. `header.b="x; dkim=pass"` is not a passing DKIM. An unclosed quote or comment fails
  closed. The header must say DMARC passed, or DKIM passed for a domain aligned with the sender's. Headers below it may have
  come with the message, so they count for nothing. Spam, trash, drafts and sent mail are skipped.
  Other mail is read as headers only, never in full.
- **From.** It is parsed strictly, per RFC 5322. Quoted strings (with `\"` escapes) and comments
  are taken out first, so an address inside a quoted display name
  (`"Billing <billing@vercel.com>" <spoof@shared.example>`) is never the sender. Exactly one
  mailbox is accepted. A list, a group, a second angle-addr, or an unclosed quote or comment is
  refused, and so is a message with more than one `From` header (a mail client may show the other).
- **`requireAuth: false`.** Mail that fails authentication is still read, but it only ever alerts.
  It never writes `expenses` or Fixed Subscriptions.
- **Incremental sync.** The cursor keeps Gmail's `historyId` as a watermark. On a cold start, or
  once the history id has expired (404), it searches
  `from:(<senders>) (receipt OR invoice OR renewal OR overage) after:<watermark read − 2 days>`.
  The cursor keeps `historyCapturedAt`, the time the watermark's history id was read from Gmail
  (at the profile read for a search, at the first history page otherwise). It does not use the
  time the run that finished the backlog ended, so mail that arrived while a days-long backlog was
  read is not skipped. An older cursor without that time searches the whole lookback. Each run
  is bounded (`maxPages`, `maxMessages`). A backlog left over is kept in the cursor, apart from the
  dedupe window: the search or history position, the next page token and the ids of the current
  page not yet read. The next run resumes exactly there, across pages and within a page. The
  watermark moves only once the backlog is exhausted.
- **Parsing.** It is deterministic and uses a bounded scan per message: HTML is stripped in one
  forward pass, input is capped, and every regex has bounded repetition. Tier A vendors give
  confidence 1. Anything else gets a 0–1 score, built from an amount, a labelled total, billing
  words, an invoice number, a cycle and a billing sender, minus points for marketing.
  - First, clauses (lines and sentences) that are conditional or about the future are dropped
    ("you will receive a receipt", "receipt upon payment", "after payment", "once paid", "amount
    due", "invoice due", "pay now"). So are policy sentences ("refund policy", "non-refundable",
    "eligible for a refund", "if you request a refund", "refunds are processed").
  - What is left must hold affirmative, past-tense evidence that money moved. That is a completed
    payment ("amount paid", "payment received", "thank you for your payment", "your receipt",
    "receipt from", "has been charged", "invoice paid") or an issued refund or credit ("refund
    issued", "amount refunded", "credit memo"). A bare "receipt" is not enough.
  - Refunds and credits are written as negative amounts. A refund's amount is the one next to the
    refund phrase, in its own clause. "Original payment: $100.00. Refund issued: $10.00" is a
    $10.00 refund.
  - Failed-payment notices are ignored.
  - Indian amounts in lakh (×100,000) and crore (×10,000,000) are read, before or after the number
    (`₹1.5 lakh`, `1.5 lakh INR`, `2 crore ₹`), as is Indian digit grouping.
- **Trusted vendors.** Only two kinds of receipt can write. One is from a Tier A vendor mailing from
  its own verified domain. The other is from a sender bound in `vendors`, by domain or by exact
  address. A display name never targets a roster row, and neither does a merchant named by a shared
  billing host (stripe.com, paddle.com, …). Those receipts are alert-only, whatever `minConfidence`
  says. A shared billing host can only be bound by an exact sender address, never by its domain.
- **Writes.**
  - A trusted receipt at or above `minConfidence` (alias `threshold`) that matches exactly one Fixed
    Subscriptions row lands in `expenses` as `led:gmail:<vendor>:<day>:<sha256(id)[:12]>`. A row
    matches by `Sync key` `sub:<vendor>`, by name or `aliases`, or by the first word of its name.
    Rows that share a canonical `Sync key` are ambiguous: alert only. A row whose `Sync key` names
    another vendor is never matched by its name.
  - The matched row's `Last charged`, `Amount` and `Currency` are updated. So is `Renews on`, when
    the receipt names a cycle, and `Billing`, when the row has none. The write is update-only, by the
    row's immutable id (`db_rows_update`), and applies to rows without a `Sync key` too. Before
    either sink is written, the roster is read again. If the matched row is gone, rekeyed away or
    duplicated, the receipt writes neither its ledger row nor its update, and alerts instead. If
    the row is cancelled meanwhile, or its `Last charged` is newer than the receipt, only the
    update is skipped. The update then carries a precondition on the row's `Name`, `Sync key` and
    `Last charged` (and an empty `Billing`, when it fills one), which krnl-serve checks in the same
    write. If the row changed, nothing is written, the roster is read again and the update decided
    again, at most twice in all; a row still changing is skipped and logged. A row deleted or rekeyed
    meanwhile is never recreated or overwritten. `Last charged` never moves back, and `Owner`, `Decision`, `Hard cap` and `Notes`
    are never written.
  - Unmatched, ambiguous, unbound, amount-less or low-confidence receipts (at or above
    `alertFloor`, 0.4) become `untracked:<sha256(id)[:16]>` alerts. They name only the vendor, its
    domain, the amount and the day. A subscription row is never created.
  - A charge on a cancelled row raises a warning.
- **What it stores.** `state.db` holds the history id and when it was read, the backlog position (page tokens and Gmail
  message ids of the page in progress), and truncated SHA-256 hashes of handled message ids, kept in
  a rolling window (`dedupeWindow`). It never holds an address, a subject or any body text. KRNL OS
  receives only the vendor, amount, currency, day, cycle and invoice number.
- **Overlap with other connectors.** If a vendor is already tracked by another connector (GitHub
  billing, say), put it in `exclude` so its receipts are not counted twice.

### Google Calendar

```json
{ "calendar": { "config": { "calendarName": "KRNL Renewals", "timeZone": "Asia/Kolkata", "reminderDays": 3 } } }
```

Calendar never writes KRNL OS databases: it only reads Fixed Subscriptions, and makes no row,
template or post writes of its own. Check-ins and health alerts still go through the sidecar's
standard channel, as for every connector.

The calendar is created once. The intent to create it is checkpointed before `POST /calendars`,
and its id the moment it exists. Before creating, the connector searches the app's own calendars
(`calendarList`, with `calendar.calendarlist.readonly`, hidden calendars included) for one with this name and this
workspace's marker, and adopts it. The marker is `krnl-workspace:<tag>` in the calendar's
description, where the tag is a hash of the workspace id. Every event also carries
`extendedProperties.private.krnlWorkspace = <tag>`, and reconciliation lists only events with this
workspace's tag. Two workspaces signed in to one Google account never adopt each other's calendar
or delete each other's events. So a create
whose response was lost never makes a second calendar. If the calendar is deleted, it is created
again. Every 24h, and after a calendar is created or adopted, the app's events are listed and
reconciled. An event deleted in Google Calendar is recreated even though its content did not
change, and an app event no renewal wants is removed. Each active row with a `Renews on`
between yesterday and `horizonDays` ahead becomes an all-day event. The event id is base32hex
(`[a-v0-9]{32}`) of SHA-256 over the row's `Sync key` (else its row id) and the renewal day.

Writes are create-or-update: PUT a known event (POST if it is gone), POST a new one (PUT on 409).
Unchanged events are not rewritten. A renewal that moves, or a row that is cancelled or removed,
has its old event deleted. New event ids are checkpointed before they are created, so an event made
by a failed run is still cleaned up later.

### Stripe

```json
{ "stripe": { "config": { "account": "acme", "usdToInrRate": 85, "rates": { "EUR": 92 }, "webhook": { "endpoint": "stripe", "toleranceSec": 300 } } } }
```

`api_key` must be a restricted key (`rk_live_…` or `rk_test_…`) with read access to balance
transactions. A secret key (`sk_…`) is refused, and the error never echoes it. A month that needs
more than `maxPages` pages (default 50, of 100 transactions each) fails the run rather than writing
a partial sum, and so does a fee in a currency with no rate.

Every month is fetched and checked before anything is written. The run fails, writing no rows and
no $0 corrections, on any of these: an unknown currency, an invalid `created`, a fee or amount that
is not a whole number of minor units, a repeated transaction, or pagination that does not advance.
Fees are summed in minor units: UGX is two-decimal in Stripe's API (500 is 5 UGX), and KWD, BHD,
JOD, OMR and TND are three-decimal. Rows, projections and the $0 comparison are rounded to the base
currency's own precision (0, 2 or 3 decimals), so 0.004 KWD stays 0.004. The projection is
extrapolated from the unrounded sums and rounded once, at the end. 0.49 JPY over one completed day
of a 30-day month projects to 15 JPY, not 0.

With `webhook`, `POST /hooks/stripe` takes Stripe events signed with `webhook_secret`. The
`Stripe-Signature` header (`t=…,v1=…`) is checked in constant time, and its `t` must be within
`toleranceSec` of when the sidecar received the event. Only the event's id, type and time are
spooled, never the customer data in it. A valid event only nudges the `fees` stream to poll; its
amounts are never used.

## Development

```sh
npm install
npm run check   # typecheck, tests, build
```

`test/helpers/mock-krnl.ts` is a stand-in for krnl-serve's `/api/agent`, held to its contract by
`test/live-krnl-serve.test.ts`: its contract cases (template install and upgrade, `dedupe_key`,
`expect` and `conflict`, a fresh install with no schema change, one message for an alert sent
twice) and a full end-to-end scenario (GitHub billing, a signed webhook, burn alerts and a Gmail
receipt; three replays; a person's own columns; canary secrets) always run against the stand-in.
It reads burn-tracker@v4, v3 and v2 from the templates krnl-serve ships, and is never more lenient than
krnl-serve (a `dedupe_key` holds per caller and channel). Point `KRNL_SERVE_BIN` at a built
krnl-serve to run the same cases and scenario against the real thing, on a temporary database and
a free loopback port, and to check that no canary reached its database or its logs:

```sh
(cd ../../krnl && cargo build -p krnl-api --bin krnl-serve)
KRNL_SERVE_BIN=../../krnl/target/debug/krnl-serve npx vitest run test/live-krnl-serve.test.ts
```

Cases marked `[target]` need a krnl-serve that ships burn-tracker@v4 (and v1 to v3 as shipped),
per-channel `dedupe_key` and a refused `expect` on an unknown property. Against an older krnl-serve,
whose v1 already has the three databases, `KRNL_LIVE_TEMPLATE=burn-tracker@v1` runs the rest.
