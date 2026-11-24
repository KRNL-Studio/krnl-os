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
  in batches of up to 500. Alerts post with their `key` as `dedupe_key`. Replaying a run never
  duplicates anything.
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

## Built-in connectors

| id            | what it does                                                                                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github`      | GitHub's enhanced billing usage, every 6h: a daily ledger in `expenses` and a monthly row in `metered` with the MTD spend and the EOM projection. During the first 3 days of a month it also fetches the previous month, for usage that arrives late, and so does a sidecar that was offline past day 3. A charge corrected back to $0 is written as 0. Secret: `pat`. |
| `webhooks`    | Spend webhooks into `metered`. The `vercel-spend` preset handles Vercel spend management: the signed body's `id` identifies a delivery, its `createdAt` orders it, and a budget scope (`budgetId`, `projectId`, `scope`) gets a row of its own. The `generic` preset takes a configured signature header, algorithm, encoding and prefix, and dot-paths into the payload. One secret per endpoint. |
| `burn-alerts` | A daily run, and again on wake. It warns about renewals due within 3 days and about spend spikes on completed days (more than twice the trailing 7-day mean, and above a floor). It also checks each metered row's MTD and projected spend against that row's own `Hard cap`, and all spend against the total monthly cap (default ₹3,00,000), alerting at 80% and 100%. Amounts are converted to one currency (`usdToInrRate`, `rates`) before they are summed. |

## Running it

```sh
export KRNL_CONNECTORS_KEY_FILE=/etc/krnl/connectors.key   # or CREDENTIALS_DIRECTORY, or KRNL_CONNECTORS_KEY_HEX
krnl-connectors link --workspace ws_123 --url https://os.example.com --owner rohit < workspace-key.txt
krnl-connectors secret set github pat --workspace ws_123     # the value is read from stdin, never argv
krnl-connectors sync --once --workspace ws_123
krnl-connectors run --workspace ws_123
```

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
  idempotently, but webhook deliveries still waiting in the spool are lost.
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
`POST /admin/events/replay` and, if `admin.secretsWrite` is on, `PUT /admin/secrets/:connector/:name`,
which takes a secret write-only.

## Development

```sh
npm install
npm run check   # typecheck, tests, build
```
