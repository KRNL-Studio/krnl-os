# what changed? releases

The project sidebar's **Releases** link opens `/w/<workspace>/p/<project>/releases`. These are native
KRNL OS screens: every read and write goes through the `whatChanged.command` action, which calls the
linked product's `/api/integration/krnl` with the encrypted product credential and the member's role.
Nothing is framed from what changed?.

An owner or admin uses **Link product** (**Manage link** once linked). The HTTPS service origin must be
in `WHAT_CHANGED_ORIGINS`; set server-only `WHAT_CHANGED_ENCRYPTION_KEY` before linking. Use a
product-scoped what changed? token with the permissions the team should receive.

The real-engine test `convex/whatChanged.test.ts` verifies encrypted storage, owner-only linking,
viewer/editor/publisher ceilings, live membership removal and blocked administration.
`tests/what-changed-policy.test.ts` checks command role lists and project binding.

## Screens and handles

- **Log** (default tab): the catch-up card (`region "Catch up"`, **Mark as caught up**), finished issues
  not yet captured (`region "Finished issues"`, **Capture** per row, **Capture all**), the record form
  (`textbox "What changed?"`, `combobox "Type of change"`, **Record**), the filter and type chips, and
  day groups of entries. Each entry row has a checkbox; choosing any shows `region "Chosen changes"`
  with **Draft a release**, which opens `releases/new?entries=…` with a list of them as the body.
- **Releases** (`?tab=releases`): Drafts, Approved, On the way, Sent columns of release cards.
- **Deliveries** (`?tab=deliveries`): receipts grouped Needs a look / On the way / Delivered, with
  **Retry**, **It was posted** and **It never arrived** for publishers.
- **Release** (`releases/<id>`): title, summary and Markdown body with **Write**/**Preview**; side
  regions `Steps`, `Details`, `Behind this release`, `Send it` (destination checkboxes, schedule,
  **Send now**/**Schedule**), `Receipts`, `Correct it`, `History`. **Save draft**/**Save** and
  **Approve revision N** sit in the sticky bar. A sent release reads as the published page.

## Local journey

The bridge only talks to HTTPS origins. For a local run, put a throwaway self-signed HTTPS proxy in
front of what changed?'s dev server, then start this skill with the proxy allowed and trusted:

```bash
WHAT_CHANGED_ORIGINS=https://127.0.0.1:5443 WHAT_CHANGED_ENCRYPTION_KEY="$(openssl rand -base64 32)" \
  NODE_EXTRA_CA_CERTS=/path/to/proxy-cert.pem node .claude/skills/verify/atlas-verify.mjs up
```

Create a product token in local what changed? (`token.create`, read+write+publish) and link with
`rpc action whatChanged:link` from a journey script that reads the token from a file, so it never
appears in argv, screenshots or output. Then:

1. Set an issue to done, open the route, **Capture** it from **Finished, not in the log yet**. The
   entry shows its `LAU-n` source link. Capturing again returns the same entry.
2. **Record** a change, choose both entries, **Draft a release**, give it a title, **Save draft**.
3. **Approve revision 1**, tick a destination in `Send it`, **Send now**. The badge reads Sending and
   the destination row shows its receipt. Drain what changed?'s queue (`POST /api/worker` with its
   local `CRON_SECRET`) and reload: the receipt reads Delivered and the release reads Sent.
4. Confirm through `rpc action whatChanged:command {command:"workspace.get"}` and the product's
   public feed (`/api/public/<slug>`).
5. Check `--phone`: no horizontal overflow, the stamp clears the title, the bar stays reachable.
6. Edit after approval must ask for a new approval; viewer and editor ceilings must still hold.

Revoke the local token, stop the proxy and always run `atlas-verify.mjs down` after the journey. Never
use a live Studio key or a production destination as a development check.
