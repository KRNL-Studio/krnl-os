# what changed? releases

The project sidebar's **Releases** link opens `/w/<workspace>/p/<project>/releases`. These are native
KRNL OS screens: every read and write goes through the `whatChanged.command` action, which calls the
linked product's `/api/integration/krnl` with the encrypted product credential and the member's role.
Nothing is framed from what changed?.

Before a product is linked the page describes the release process. An owner or admin gets
**Set up releases**. Follow the [manual linking instructions](../../../../docs/go-live.md#link-releases-and-product-docs-by-hand).
Link an existing product with a product token. Once linked, **Manage products** sits in the header's
"⋯" menu (`button "More actions"`).

The core tests in `krnl/crates/krnl-api/src/functions/what_changed/` cover encrypted storage,
linking by owners and admins, role limits, membership removal and blocked administration.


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
  (**Unlink <name>**) after an `alertdialog "Unlink <name>?"` is answered
  **Unlink** (Cancel has the focus; Escape keeps the product). One product shows none of this.
  Check the other links still work. In what changed?, revoke the removed product's token manually.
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
  sent again by the core scheduler (`releaseFeeds:sweep`, every five minutes).
  With no repository, **Connect GitHub** opens `changelog?github=manage`.
  `releaseFeeds:list` reads it back. See the tests in
  `krnl/crates/krnl-api/src/functions/release_feeds/` for forwarding and retries.
- **Releases** (`?tab=releases`): `list "Releases"` grouped Drafts, Approved, On the way, Sent; a row has the
  version, the title, its type and one fact (revision, when it went or goes). An approved release shows the waiting
  dot to a publisher only.
- **Deliveries** (`?tab=deliveries`): receipts grouped Needs a look / On the way / Delivered, with
  **Retry** and **It was posted** on the row and **It never arrived** in its menu, for publishers.
- **Release** (`releases/<id>`): a record page. The title is the heading and can be edited; summary and Markdown
  body with **Write**/**Preview**. The header holds the state, **Save**, `button "Approve revision N"` and "⋯" with
  **History** (a dialog) and **Create a correction**. The side column holds the properties, `Behind this release`,
  `Send it` (destination checkboxes, schedule, **Send now**/**Schedule**) and `Receipts`.

## Local check

The dogfood journey checks the disconnected changelog. Publishing to what changed?
needs a companion service. The local verify instance does not enable it.
