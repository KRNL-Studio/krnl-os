# KRNL OS status Worker

Cloudflare runs the health checks outside Fly every two minutes. The public status page is at `/`.
The same data is available as JSON at `/api/status`. Both report public service names, the latest
check time, probe durations and up to ten recent incidents. Both read the same snapshot from KV.

## Checks and alerts

- A probe accepts HTTPS responses with a 2xx status and requires `ok: true` when the response has a
  JSON `ok` field. It skips redirects and measures time through the response body. The deadline is
  10 seconds and the body limit is 16 KiB.
- The first failure shows as **Investigating**. Two consecutive failures open an incident and send an
  email. An open incident sends one reminder every six hours. The first subsequent success closes it
  and sends a recovery email.
- Changes from several targets in one run share an email. The Worker saves new notices before
  sending. It retries failed sends for up to an hour and reuses the same Resend idempotency key, so
  confirming a previous send does not send another email.
- Workers check HTTPS availability, but do not expose the outbound peer certificate's expiry. The
  14-day expiry warning is unavailable. [Workers TLS API coverage](https://github.com/cloudflare/workerd/issues/6924)
- The pilot's `/healthz` does not report the last verified backup. The Worker cannot alert on backups
  older than two hours. [Health handler](../../krnl/crates/krnl-api/src/lib.rs)

## Free tier

The latest check time changes each cron tick. One KV write saves that time, all target states,
incident history and pending mail together. An old or repeated tick that sees the newer snapshot
skips the write. Public requests do not write. The schedule needs at most
`24 × 60 ÷ 2 = 720` writes per day across all targets. That leaves 280 of the 1,000 daily writes
available for other KV use on the account. Cron uses 720 KV reads per day and each public page or
API request uses one read. KV is eventually consistent, so the page can briefly show the previous
snapshot. Run one cron writer per namespace. Up to 20 targets are supported, with five probes
running at a time. [Workers KV pricing](https://developers.cloudflare.com/kv/platform/pricing/) ·
[Workers KV read consistency](https://developers.cloudflare.com/kv/api/read-key-value-pairs/)

Resend Free includes 100 emails per day and 3,000 per month. One continuously failing target needs
one outage email, at most four reminders per full day and one recovery email. Frequent outages can
exhaust the shared email quota. Keep the account on Free. Resend can reject mail at the quota, in
which case the status page still updates and the Worker retries within the same one-hour window.
[Resend pricing](https://resend.com/pricing) · [Resend idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys)

## Local checks

From `ops/status-worker/` with Node.js 22.18 or later:

```sh
npm ci
npm run check
npm test
npx wrangler deploy --dry-run
```

The tests mock health requests, Resend and KV. These commands need no Worker secrets.

## Deploy

1. Use a Cloudflare Workers Free account and a Resend Free project. Verify `krnl.studio` in Resend
   and provision a send-only API key for that domain.
2. From this folder, run `npx wrangler kv namespace create krnl-status --no-update-config`.
   Replace the placeholder ID in your local copy of `wrangler.toml` with the resulting namespace ID.
3. Prepare a private JSON secrets file outside the checkout. Set the following four string values.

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
4. Run `npx wrangler deploy --secrets-file /path/to/private/secrets.json`. Wrangler uploads the
   secrets with the Worker. Leave the actual binding values outside Git. [Wrangler secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
5. Open the resulting `workers.dev` URL and its `/api/status` route. The first scheduled run
   populates the snapshot once Cloudflare activates the cron trigger. The public checks display
   only the names you chose. To add endpoints later, update the Worker secret `TARGETS`. Use a
   new ID when a target changes to a different service. Monitor only endpoints that are expected
   to stay online, since probing an idle workspace could wake it.
