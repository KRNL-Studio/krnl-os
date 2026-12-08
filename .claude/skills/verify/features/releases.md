# what changed? releases

The project sidebar's **Releases** link opens `/w/<workspace>/p/<project>/releases`. These are native
KRNL OS screens: every read and write goes through the `whatChanged.command` action, which calls the
linked product's `/api/integration/krnl` with the encrypted product credential and the member's role.
Nothing is framed from what changed?.

Before a product is linked the page is one line, "Releases are not set up", and an owner or admin gets
**Set up releases**: the enable dialog where this server can provision (see below), else the link form. Once linked,
**Manage products** sits in the header's "⋯" menu (`button "More actions"`). The HTTPS service origin must be
in `WHAT_CHANGED_ORIGINS`; set server-only `WHAT_CHANGED_ENCRYPTION_KEY` before linking. Use a
product-scoped what changed? token with the permissions the team should receive.

The real-engine test `convex/whatChanged.test.ts` verifies encrypted storage, owner-only linking,
viewer/editor/publisher ceilings, live membership removal and blocked administration.
`tests/what-changed-policy.test.ts` checks command role lists and project binding.

## Screens and handles

- **The header** (spec 7): Filter (Type, on the log only), the view switch (`radiogroup "View"`: **Log**,
  **Releases N**, **Deliveries N**; on a phone it moves into Display), **New release**, and "⋯" with **Public
  changelog**, **From GitHub**, the products when there are several, and **Manage products**.
- **Log** (default view): the catch-up line (`region "Catch up"`, **Mark as caught up**), the record form
  (`textbox "Record a change"`, `combobox "Type of change"`, **Record**), finished issues not yet captured
  (`region "Finished, not in <log> yet"`, **Capture** per row, **Capture all**), and the entries in day groups
  (`list "Log"`). Each entry row has a checkbox; choosing any shows the selection dock with **Draft a release**,
  which opens `releases/new?entries=…` with a list of them as the body.
- **Several products** (KOB-43): a project links up to 20. With two or more, the "⋯" menu gains a **Product**
  group with the one on screen ticked, the address carries `?product=<id>` (every tab, release page and the trail back keep it,
  and an id that is not linked opens the first product), the finished-issues region asks `combobox "Capture to"`
  (each row's button reads **Capture LAU-n to <name>**), and a release page's trail reads **<name> releases**.
  **Manage products** opens **Add a product**; its footer unlinks only the product on screen
  (**Unlink <name>**), revoking only that product's token, after an `alertdialog "Unlink <name>?"` is answered
  **Unlink** (Cancel has the focus; Escape keeps the product). One product shows none of this.
- **The GitHub dialog** (KOB-21): `journeys/github-dialog.mjs` (also `--phone`) gives a project nine
  repositories, in the browser only, and checks the dialog stays on screen, scrolls and Connect can be pressed.
- **From GitHub** (KOB-44), from the "⋯" menu: `dialog "From GitHub"` with a summary ("2 of 2 repositories send to
  the log") as its description (the choices are disabled for someone who is not an owner or admin). Each of
  the project's GitHub repositories has `combobox "What <owner/repo> sends"`: Nothing, Merged pull requests, or
  Pushes to <its default branch>. Under it: what was last sent ("Last sent …") or not ("Not sent …"), or what goes
  next; "N changes on the way." while what changed? is being tried again; "N changes weren't sent." once it stopped
  trying, with **Send again** (`button "Send again from <owner/repo>"`, owners and admins) that returns how many it
  sent again; and a warning when the product does not list that repository (what changed? refuses it). Each change
  waits in `releaseFeedQueue` until what changed? answers: tried again 5 times over about ten hours while it cannot
  be reached, stopped at once when it refuses. Its `due` says when it is next sent; a try lost with the server is
  sent again by the five-minute sweep (`releaseFeeds:sweep`, from `/api/jobs`) once that passes. With no repository, **Connect GitHub** opens
  `changelog?github=manage`. `releaseFeeds:list` reads it back. What the App forwards is tested in
  `convex/releaseFeeds.test.ts`; `features/releases/github-feeds.mjs` drives the panel (certificate setup as in
  **Link errors**). Connecting a repository needs GitHub, so that journey writes two repositories into the
  instance's own schema.
- **Releases** (`?tab=releases`): `list "Releases"` grouped Drafts, Approved, On the way, Sent; a row has the
  version, the title, its type and one fact (revision, when it went or goes). An approved release shows the waiting
  dot to a publisher only.
- **Deliveries** (`?tab=deliveries`): receipts grouped Needs a look / On the way / Delivered, with
  **Retry** and **It was posted** on the row and **It never arrived** in its menu, for publishers.
- **Release** (`releases/<id>`): a record page. The title is the heading and can be edited; summary and Markdown
  body with **Write**/**Preview**. The header holds the state, **Save**, `button "Approve revision N"` and "⋯" with
  **History** (a dialog) and **Create a correction**. The side column holds the properties, `Behind this release`,
  `Send it` (destination checkboxes, schedule, **Send now**/**Schedule**) and `Receipts`.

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

## Link errors

The link panel shows what the server said, not a generic message. `features/releases/link-errors.mjs`
drives each case against a stand-in service (it answers like the real `/api/integration/krnl`: 401 for a
token it does not know, 403 for a product mismatch) and screenshots them: origin not approved, token
rejected, token for a different product, token that reaches more than one product, an address that does
not answer like what changed?, an unreachable service, then a successful link once it is back.

```bash
D=$(mktemp -d)   # a cert with SANs IP:127.0.0.1 and DNS:localhost, one certificate per file
openssl req -x509 -newkey rsa:2048 -nodes -keyout $D/key.pem -out $D/cert.pem -days 2 -subj /CN=localhost \
  -addext "subjectAltName=IP:127.0.0.1,DNS:localhost"
export ATLAS_VERIFY_WHAT_CHANGED_ORIGIN=https://127.0.0.1:58442 ATLAS_VERIFY_WHAT_CHANGED_CA=$D/cert.pem \
  ATLAS_VERIFY_FIXTURE_KEY=$D/key.pem
node .claude/skills/verify/atlas-verify.mjs up
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/releases/link-errors.mjs   # add --phone too
node .claude/skills/verify/atlas-verify.mjs down
```

The unapproved-origin case uses the next port up, which is never in `WHAT_CHANGED_ORIGINS`.

## Enable releases

Where `WHAT_CHANGED_ORIGIN`, `WHAT_CHANGED_SECRET`, `WORKOS_API_KEY` and `ATLAS_PUBLIC_URL` are all set, the Releases
page offers **Set up releases** (a dialog with the tabs **New changelog**, **Use an existing product** and
**Self-hosted**). `whatChanged:status` carries `provisioning`: the what changed? address it would use,
or null. The server signs an assertion for the person, calls the what changed? provisioning route, and saves the
sealed token it returns. **Unlink** revokes that token first.

`features/releases/enable.mjs` drives all of it against a stand-in what changed? that checks the assertion the way the
real route does (`hub/tests/helpers/provision-standin.mjs`, written without sharing code with KRNL OS). The same certificate setup as
**Link errors** is needed, and `environment.mjs` then also gives the instance a synthetic `WHAT_CHANGED_ORIGIN`,
`WHAT_CHANGED_SECRET` and `WORKOS_API_KEY`, and `hub/verify/workosStandin.ts` answers the one WorkOS read (the dev
user, with a verified email) inside the server process; any other WorkOS address fails. Nothing real is contacted.

```bash
# the certificate and the exports are the ones in Link errors, then:
node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/releases/enable.mjs   # add --phone too
```

It checks, and screenshots: the address pre-filled from the project name; a taken address with the suggestion as a
button; what changed? down, with nothing saved; enabling once it is back; **Use an existing product** with the
workspace picker (products already linked here are marked and disabled); the manual form; adding a second product
beside the first (no token is revoked); the switcher, `?product=`, **Capture to** sending the capture to the
chosen product with its own token, a reload keeping the product, and a new release's trail leading back to it;
unlinking one product, then the other (each revokes only its own token); enabling again (same product, new token);
and an unlink whose revoke fails (the link is still dropped and the person is told).

`features/releases/agent.mjs` (KOB-142) does the same as an agent over `/api/agent`, with the same fixture:
`release_status`, `release_products` and `release_enable` as the device's owner (the stand-in's record shows what
changed? was asked in the owner's name), the Releases page showing the new product, `release_drafts`, and
`release_unlink`, after which the page offers **Set up releases** again.

An enable records itself on the project (`whatChangedOpen`, never shown or exported) and sends its id as `enableId`
before what changed? makes a token (KOB-119). A lost or unreadable answer, or a link that cannot be saved, ends it with
`token.revoke {enableId}`, which also refuses a late enable with that id; failing that, `whatChanged.settle` tries again
from the end of the lease, and the project cannot be deleted for good until it has. With what changed? down, the
dialog's error therefore takes a few seconds longer. `convex/whatChangedEnable.test.ts` covers the cases.

`features/releases/switch-while-writing.mjs` records a change on one product, holds what changed?'s answer, switches
to the other product and types there, then lets the answer through: the second product's log and the typed text
must stay on screen.

Each enable spends the person's provisioning allowance (30 calls in 10 minutes, `whatChanged.ts`). One run of
this journey uses most of it, so leave about ten minutes before the `--phone` run, or it fails with "Too many
attempts". Each result is cross-checked against `whatChanged:status` and the stand-in's own record.

`features/releases/provision-roundtrip.mjs` runs KRNL OS's real provisioning client against what changed?'s real
route, commands and database (PGlite) in one process, with only the network hop replaced. It needs a what changed?
checkout at main with dependencies installed, and runs from there:

```bash
git -C <what-changed> worktree add --detach .claude/worktrees/roundtrip github/main   # then link or install node_modules
cd <that worktree> && WHAT_CHANGED_CHECKOUT=$PWD node <krnl-os>/.claude/skills/verify/features/releases/provision-roundtrip.mjs
```

When `hub/convex/lib/provision.ts` or what changed?'s `lib/server/krnl-provision.ts` changes, run it again.
