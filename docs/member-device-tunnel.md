# Member-device tunnel

A member can publish forms and connect Dev mode on outside sites from one designated home device with an owner-managed named Cloudflare Tunnel and a dedicated HTTPS hostname. The browser connects to Cloudflare. Cloudflare terminates HTTPS and can see the form URL, answers and response, as well as Dev mode paths, credentials, screenshots and responses. Its connection to the device's connector is encrypted. KRNL OS's hosted application is outside this request path.

The device needs no inbound TCP port. The supervised, unprivileged connector connects to a separate HTTP/1 Unix socket. The device's normal app listener and UI, RPC, agent, MCP, native authentication and generic storage routes stay private. Dev mode uses its own allowlist.

## Device integration

The tunnel is off until configured. The member service owns both handles for one designated workspace.

1. Create a short, absolute runtime directory on the device, owned by the app and connector account, with mode `0700` and stable parent directories. Bind `krnl_api::public_ingress::PublicIngress::bind(directory, hostname, workspace_id)`. It creates `public.sock` with mode `0600`. A second bind fails. After an abrupt exit, verify that the old process has stopped before removing a stale socket.
2. Call `krnld::public_tunnel::start(config, ingress.socket_path(), ingress.hostname())`. Supply the absolute path to the installed `cloudflared`, the named tunnel's UUID and the absolute path to its owner-readable credentials file. The supervisor writes a private connector config containing the path to the credentials and one hostname-to-socket mapping with a 404 catch-all. It reaps the connector and restarts it with a 1 to 30 second backoff. Connector output is discarded, automatic updating is disabled, and the credentials themselves never enter the child command line or the generated config. Run both processes as the same unprivileged account. Processes running as that account are inside the Unix socket's trust boundary.
3. Call `ingress.set_profile(Some(app))` after the enrolled home profile can serve the workspace. Call `ingress.set_profile(None)` before locking, removing or switching that profile. It waits for entered form transactions and refuses queued work. To disable the tunnel, clear the profile, await the connector's `shutdown()`, then drop the ingress. Recreate both handles when the hostname or workspace changes. An app without a binding keeps its existing form links.

Use `krnld member-sync --tunnel-config PATH` for an unattended profile. Give it `--ui PATH` with a built desktop
bundle to serve the Dev mode frame script. The optional loopback console can use that same bundle to review codes.

When the desktop app owns the profile, start it with `--public-ingress PATH`. The JSON file contains
`directory`, `hostname` and `workspace` as above. Run the named connector under a separate supervisor as the
same unprivileged account with that hostname pointed to `unix:<directory>/public.sock`. The desktop attaches
only when its enrolled profile can serve the configured workspace. The desktop and windowless service each
require the database lock, so choose which one owns the profile.

## Public HTTP contract

- The origin host must be the exact configured lower-case hostname. `GET` and `POST /api/forms/<token>` take a token of 64 lower-case hexadecimal digits. Dev mode has the separate targets below. Percent escapes, dot segments, absolute targets and path aliases are refused. The hostname mismatch returns 421 and a route outside the allowlist returns 404.
- The connector supplies exactly one `CF-Connecting-IP` value. The ingress parses it as an IP address, canonicalises IPv4-mapped IPv6, and passes a typed address to the controller. Form requests keep `Content-Type`. Dev mode receives only `Content-Type`, `Origin`, `Authorization` and, for screenshot upload, its ticket header. An absent, duplicate or invalid address returns 400.
- Ingress admits at most 120 requests per address and 600 per configured hostname in any sliding minute, with 16 requests in flight and a 15-second deadline. Budget or concurrency refusals return 429 with `Retry-After`. Headers have a separate five-second read limit. A slow request body returns 408 and a controller deadline returns 504. Requests with an oversized declared or streamed body return 413. Form POSTs retain the 256 KiB cap, and form GETs take no body.
- The controller still applies its 60/minute page, 10/minute per-IP submit, 100/minute shared submit and per-form daily limits. It checks current publisher access, optional Turnstile, the honeypot and token revocation. Form responses carry `Cache-Control: no-store`. This app adds no request logs to the public listener.
- A running ingress with no available profile returns 503 with `Retry-After: 5`. When the host or connector is offline, Cloudflare supplies its unavailable response. A disconnect before an entire POST is received saves no response. A disconnect after a POST entered its database transaction can leave the outcome unknown to the browser. Check for the response on the device before choosing to submit it again. The listener and supervisor keep no request queue, replay or alternate device.

## Member Dev mode

The public GET routes are `/api/devmode/frame?site=<id>`, `/devmode-frame.js` and
`/.well-known/devmode-jwks.json`. The frame's single `site` argument is the only permitted public query.
Public POST routes are `/api/devmode/handoff/start`, `/api/devmode/handoff/poll`,
`/api/devmode/call` and `/api/devmode/screenshot`. These requests stay on the publication origin.
The native approval endpoint stays on the app listener.

Use the pinned `@krnl/devmode` loader with `memberOrigin` set to the publication origin. Set the app's
pass verifier issuer to that same HTTPS origin. Open Dev mode on the external site, start the request
and enter the eight-digit code in the project's Dev mode page on the member's device. Check the site
and exact address before approving. The request expires after five minutes.

## Owner setup and live check

1. In the owner's Cloudflare account for the dedicated publication domain, create a locally managed named tunnel using `cloudflared tunnel login` and `cloudflared tunnel create <name>`. Store its issued credentials file in an owner-only directory and set its mode with `chmod 600 <credentials-file>`. Run `cloudflared tunnel route dns <tunnel-uuid> <publication-hostname>` and wait for the proxied DNS record and an active HTTPS certificate. Keep a single connector on the designated device. [Create a locally managed tunnel](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/create-local-tunnel/)
2. Configure a **Bypass cache** Cache Rule for the whole hostname and require HTTPS. Keep `CF-Connecting-IP` present, turn off Pseudo IPv4 overwrite and leave URL normalisation to the origin off so the ingress can check the original path. Keep Workers, URL rewrites, load balancer failover, automatic request retries, and request-level logging or tracing off for this hostname. Remove visitor-supplied `Idempotency-Key` and `X-Idempotency-Key` at the edge. [Cache Rules settings](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/) · [Cloudflare request headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/)
3. With the H3 wiring installed, start the designated member service with the UUID, credential path, hostname and workspace. Keep the device's inbound ports closed. Publish a test form and copy its HTTPS URL from Forms. On a browser on a second network, such as a phone on mobile data, open the URL, confirm the form loads, submit one distinctive response and verify exactly one new row on the home device. In browser network details check `Cache-Control: no-store` and confirm the response was not a cache hit. Test validation and a form with a configured HTTPS redirect. Percent-encode one hex character of the test token in the address bar and confirm the encoded path is refused.
4. On the same second network, open `https://<publication-hostname>/api/health`, `/api/rpc` and `/agent/atlas-runner.mjs` on that hostname. Confirm all are refused. Temporarily make the profile unavailable while the connector runs and confirm the form returns 503 with `Retry-After`. Restore it and check the same link loads.
5. Take the device and its connector offline. On the second network, reload the form and confirm the edge's unavailable response and absence of a cached page. Bring the device back, check the link and inspect the row count for duplicate responses. Regenerate the link on the device and check that only the new link works. Confirm these checks with the real zone settings before enabling a production hostname. [Cloudflare Tunnel troubleshooting](https://developers.cloudflare.com/tunnel/troubleshooting/)
