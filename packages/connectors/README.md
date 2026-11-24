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
  with the run's success, only after every upsert and alert the run started has been acknowledged.
  If anything fails, the old cursor stays and the next run replays the same work.
- **People's columns stay theirs.** `Decision`, `Owner` and `Hard cap` are dropped from anything a
  connector writes.
- **Secrets stay in.** Every secret the vault holds is scrubbed from log lines, from stored and
  thrown errors, and from every request body sent to `krnl-serve`. That covers the raw value and its
  URL-encoded, JSON-escaped, base64 and hex forms.

## Built-in connectors

| id            | what it does                                                                                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github`      | GitHub's enhanced billing usage, every 6h: a daily ledger in `expenses` and a monthly row in `metered` with the MTD spend and the EOM projection. During the first 3 days of a month it also fetches the previous month, for usage that arrives late. Secret: `pat`. |
| `webhooks`    | Spend webhooks into `metered`. The `vercel-spend` preset handles Vercel spend management. The `generic` preset takes a configured signature header, algorithm, encoding and prefix, and dot-paths into the payload. One secret per endpoint. |
| `burn-alerts` | A daily run, and again on wake. It warns about renewals due within 3 days and about spend spikes on completed days (more than twice the trailing 7-day mean, and above a floor). It also checks MTD and projected spend against each provider's `Hard cap` and against the total monthly cap (default ₹3,00,000), alerting at 80% and 100%. |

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

- `vault.json` holds the secrets. Each entry is encrypted with AES-256-GCM under
  `HKDF-SHA256(masterKey, salt = workspaceId, info = "krnl-connectors-vault-v1")`. The AAD
  `${workspaceId}\0${connector}/${name}` stops an entry from decrypting after it is copied to another
  workspace or renamed to another secret.
- `state.db` holds cursors, stream health, the webhook spool and the keys of alerts already posted.
  It is a disposable cache with no secrets in it. You can delete it: the next sync replays
  idempotently.
- `config.json` holds the KRNL URL, the owner and the configuration of each connector. The workspace
  key itself is kept in the vault.

The scheduler ticks every 30s against the wall clock. After a sleep, each overdue stream runs once,
however many periods it missed, after a random wake delay of 5–15s. Failures back off with jitter,
up to an hour between attempts. After 3 failures in a row, a `health:<connector>:<day>` alert is
posted.

`POST /hooks/:endpointId` rejects a body over 256 KiB before buffering it. It checks the HMAC over
the raw bytes in constant time, and answers `401` to a bad signature without storing anything. Each
event is spooled once, by `(endpoint, event id)`, and processed after the `200`. The admin listener
is bound to `127.0.0.1` only. `GET /admin/status` returns health and secret names, never their
values. `PUT /admin/secrets/:connector/:name` takes a secret write-only, if `admin.secretsWrite` is
on.

## Development

```sh
npm install
npm run check   # typecheck, tests, build
```
