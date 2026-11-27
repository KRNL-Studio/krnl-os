# KRNL OS status Worker

Cloudflare runs the health checks outside Fly every two minutes. The public status page is at `/`.
The same data is available as JSON at `/api/status`. Both report public service names, the latest
check time, probe durations and up to ten recent incidents. After more than ten minutes without
a completed check the page says **Monitoring is stale**. The API sets `stale: true` and each
target's `status` to `stale`. Both retain the last check time and incident history.

## Checks and alerts

- A probe accepts HTTPS responses with a 2xx status and requires `ok: true` when the response has a
  JSON `ok` field. It skips redirects and measures time through the response body. Each probe has
  five seconds and a 16 KiB body limit. Probes and mail share a 20-second deadline per tick.
- The first failure shows as **Investigating**. Two consecutive failures open an incident.
  Continued failures generate a reminder every six hours. Three consecutive healthy checks close
  an incident and generate a recovery notice.
- Notices for all targets share one email. The Worker saves one pending summary for each target
  until Resend accepts the email. A summary gives the latest incident state and counts missed
  outage, recovery and reminder notices.
- Failed sends are retried with backoff from two to sixteen minutes. An unchanged summary reuses
  its Resend idempotency key. If a response is lost, an updated summary can repeat an earlier
  notice. Resend keeps idempotency keys for 24 hours.
  [Resend idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys)
- Workers check HTTPS availability, but do not expose the outbound peer certificate's expiry. The
  14-day expiry warning is unavailable. [Workers TLS API coverage](https://github.com/cloudflare/workerd/issues/6924)
- The pilot's `/healthz` does not report the last verified backup. The Worker cannot alert on backups
  older than two hours. [Health handler](../../krnl/crates/krnl-api/src/lib.rs)

## Free tier

Workers KV is eventually consistent. The Worker uses one SQLite-backed Durable Object on
Workers Free to keep the latest snapshot, incident history, pending notices and mail budget
together. It queues overlapping ticks and discards duplicate or older ticks by scheduled time.
It runs up to five probes at a time across at most 20 targets. Each cron tick and each successful
public page or API request uses one Durable Object call. The schedule uses up to 720 calls a day.
Each new tick writes one snapshot, with one extra write after an accepted send.
[Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
[Durable Object storage consistency](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)

Resend Free includes 100 emails per day and 3,000 per month. The Worker reserves at most 20
send attempts across all targets per UTC day, including attempts that fail or time out. Once the
budget is spent, checks and incident history keep updating. The next eligible email includes
notices held over from that day.
[Resend account quotas](https://resend.com/docs/knowledge-base/account-quotas-and-limits)

## Local checks

From `ops/status-worker/` with Node.js 22.18 or later:

```sh
npm ci
npm run check
npm test
npx wrangler deploy --dry-run
```

The tests mock health requests, Resend and Durable Object storage. These commands need no Worker secrets.

## Deploy

1. Use a Cloudflare Workers Free account and a Resend Free project. Verify `krnl.studio` in Resend
   and provision a send-only API key for that domain.
2. Prepare a private JSON secrets file outside the checkout. Set the following four string values.

   | Binding | Value |
   |---|---|
   | `TARGETS` | A JSON-encoded array of objects with `id`, `name` and `url` strings. Start with the pilot's HTTPS `/healthz` endpoint. Use a stable lowercase ID and a name safe to publish. |
   | `ALERT_FROM` | A sender on the verified domain, for example `status@krnl.studio`. |
   | `ALERT_TO` | The operator's email address. |
   | `RESEND_API_KEY` | The send-only key from VaultOS. |

   An example value for `TARGETS` in that secrets file:

   ```json
   "TARGETS": "[{\"id\":\"pilot\",\"name\":\"KRNL OS pilot\",\"url\":\"https://service.example/healthz\"}]"
   ```
3. Run `npx wrangler deploy --secrets-file /path/to/private/secrets.json`. Wrangler applies the
   SQLite Durable Object migration and uploads the secrets with the Worker. Keep the binding
   values outside Git. [Wrangler secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
4. Open the resulting `workers.dev` URL and its `/api/status` route. The first scheduled run
   populates the snapshot once Cloudflare activates the cron trigger. The public checks display
   only the names you chose. To add endpoints later, update the Worker secret `TARGETS`. Use a
   new ID when a target changes to a different service. Monitor only endpoints that are expected
   to stay online, since probing an idle workspace could wake it.
