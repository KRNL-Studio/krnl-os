# Rust core: where it answers differently from main

This is a historical record. Source paths for the former TypeScript service and its
comparison tools refer to commit `837a282a`. The current service runs on the Rust core.


Every call the core serves answers as the TypeScript backend on `main` does: the same checks in the same
order, the same refusals and the same results. This file lists the few places where it does not, on
purpose, and who decided each one. A difference that is not listed here is a bug in the core.

## 20 Dec 2026 · Seven verified copies of the desktop home

Decided for the local home backup work, for the owner's review.

The desktop takes a private SQLCipher `VACUUM INTO` copy beside the database. It checks the
key, encryption and integrity before publishing or pruning. It counts only verified files
towards seven. An unreadable file stays for investigation. The name `backups/home-<Unix
milliseconds>.db` records the start of the copy. A custom database name gets its own
`.backups` folder. On launch we check copies newest first. Every five minutes we compare
the clock with the last verified time, so a restart or sleep cannot reset the 24 hours.
A manual copy or a copy before a schema upgrade starts the same 24 hours. A failed daily
copy is retried. A failed pre-upgrade copy stops the upgrade.

Only the desktop's loopback windows can ask for a copy or its status. Restore takes the
database and offline maintenance locks before starting any core. It keeps the old files
together without opening them, since damage may prevent a checkpoint. The import marker
guards the change of journals. A fence or move blocks restore. These copies need the same
disk and key. Use a portable `.krnl` export elsewhere for loss of the computer.

**20 Dec 2026, issue #694.** Keep the newest verified copies up to seven or 2 GiB
in total, whichever comes first. Always keep the newest two once they exist. This keeps
a week of daily copies for small homes. A 5 GiB home needs about 10 GiB for two copies
and room for one more while we make and check it. Only prune after success. Settings
counts all copies and their bytes, including unreadable files outside the budget.

Check the backup disk for the database size plus 64 MiB before staging a copy. Include
committed pages still in the write-ahead log. The margin matches the allowance for
compaction. A shortfall stops an upgrade and tells the user to free space. Where the
system cannot report free space, skip the check and let the copy itself find out, so
an unanswered question never stops a backup or an upgrade.

Keep a private `.verified` record beside the copies. Match names, sizes and modification
times so unchanged copies need no further integrity scan on launch or during pruning.
Authenticate the record with the database key so damage or a different key forces a
fresh check. Losing the record is harmless. Restore always checks the file in full.

## 16 Dec 2026 · A hosted account with no email types DELETE MY ACCOUNT

Decided by the fix B lead, for the coordinator's review. A hosted sign-in keeps only the email address
it gives, so a hosted account can have none. `accountDeletion:schedule` on the TypeScript backend now asks
such an account to type `DELETE MY ACCOUNT` (`NO_EMAIL_CONFIRM` in `hub/shared/deletion.ts`), trimmed but
not case-folded, and refuses anything else with `bad_request` "Type DELETE MY ACCOUNT exactly as it is
shown". The recent sign-in is still required. The core keeps the 20 Nov rule below: a profile with no email
types the words in `hub/src/pages/localProfileConfirm.txt`, and scheduling needs the operating system's
own authentication, which only the native app can give.

## 16 Dec 2026 · A hosted WorkOS core deletes a deleted account's WorkOS login, when told to

Work package 12 of the move to the Rust core (docs/cutover.md). Decided by the wave 3 cutover lead while
The owner was away, for his review.

On `main`, the day an account is deleted, the same write that purges it schedules `accountDeletion:deleteLogin`
(`hub/convex/accountDeletion.ts:143-145`), which deletes the person's WorkOS user, counts a 404 as done, and
tries again hourly up to 24 times. The core now does the same, in the same order, with one difference: it does
it only on a WorkOS core with its own WorkOS client (`--workos-client-id`, whose API key it uses) that is told
to with `KRNL_WORKOS_DELETE_LOGINS=1`. A local core and a token core never schedule it, and a job scheduled
before a core stopped deleting logins sends nothing. `main` needs no switch, as os.krnl.studio is the only
place it runs; the core also runs as KRNL Cloud workspaces and the pilot, where the WorkOS environment, and
so the person's login, is shared with other workspaces and must not be deleted from one of them. The same
goes for os.krnl.studio if decision D1 moves other workspaces to cores of their own on the same WorkOS
environment, so `fly.prod.toml` ships with the switch off and the runbook (step 1.4) leaves it to the owner.
Every WorkOS login bound to the account as a sign-in is deleted: `krnl-serve auth rebind --also` can give a
person a second. The user row's own `tokenIdentifier` is not read, as `main` reads it: on the core a row's
`tokenIdentifier` never chooses who signs in, so it does not choose whose login goes.

Like `main`, the core does nothing about other apps that share the WorkOS environment: their sign-in goes
too. The runbook asks the owner to check that before the cutover. A hosted core still cannot schedule an
account deletion today: `native_auth::require_recent` refuses every caller but the core's own launch
identity, so a WorkOS member is always asked to sign in again. Until a hosted recent sign-in is ported, this
runs only for a deletion scheduled some other way.

## 16 Dec 2026 · A hosted core seals what changed? links with the legacy key

Work package 5 of the move to the Rust core (docs/cutover.md, decision D4). Decided by the wave 3 cutover
lead while the owner was away, for his review.

The 20 Nov entry below left the core with no key, so every what changed? seal and open answered
`not_configured`. On a hosted core (token or WorkOS sign-in) the seam, `key` in
`krnl/crates/krnl-api/src/functions/what_changed/lib.rs`, now reads `WHAT_CHANGED_ENCRYPTION_KEY` as `main`
reads it (`hub/convex/lib/whatChanged.ts:133-137`, Buffer's base64), so a hosted core seals and opens exactly
as os.krnl.studio does, and a credential either one sealed opens on the other. what's true? already did the
same with `WHATS_TRUE_ENCRYPTION_KEY`. A key set but not 32 bytes is named by `/api/health?deep=1`, as
`main`'s own check names it.

A local core (the desktop) is unchanged: it reads no such key from its environment, and its links stay
sealed with the device's key (`local:`). Today's export removes the links (`projects.whatChanged`), so after
the move each project links again; with the key set, that works on the core with a pasted product token.
Enable releases is still not ported, so it answers `not_set_up` where it answered `not_configured`.

## 16 Dec 2026 · The last `unported!` stops are named refusals

Decided by the wave 2 core lead while the owner was away, for his review. The core had two paths that answered
"Not in the desktop app yet" because they could not do what today's backend does. Neither is reachable from a
valid page, so each is now a refusal that says what is wrong, and nothing is written:

- A page whose content would not read back the same once stored (for example a mark on the document root,
  which passes `check_document`) is refused with `bad_request` "This page has content that cannot be saved as
  written" (`functions/doc_content.rs`). Today's backend stores a page as ProseMirror JSON and keeps such a
  mark. The core stores a page as Yjs data, whose root fragment cannot hold one.
- A document block that is a bare string with a character outside the Basic Multilingual Plane (an emoji, say)
  is refused with `bad_request` "A block that is text cannot hold characters outside the Basic Multilingual
  Plane" when mention names are filled in (`functions/doc_mentions.rs`). Today's backend spreads the string
  into lone surrogates, which JSON in the core cannot hold. A string block without such characters still
  answers as today's does.

The agent API's fallback for an action with no implementation (`Action::Unported`) is gone: every action in
`ACTIONS` has its own arm, and a test fails if one is added without it. `node_to_block` meeting a `bnBlock` node
other than `blockContainer` now says "Unknown bnBlock node" rather than "Unported": none exists in the core's
schema, and a test fails if one is added without a reading of its own.

## 16 Dec 2026 · A stored table too large to lay out is named, not half moved

Decided by the wave 2 core lead while the owner was away, for his review. Today's checks of new blocks refuse a table
with more than 1,000 rows, 1,000 cells in a row, 10,000 cells or 1,000 column widths, or a span over 1,000. Since
11 Dec the core also refuses a table wider than 1,000 grid columns, spans counted (`krnl-docs` `document.rs`):
that bounds the memory of the grid a table is laid out on and the time to place each cell, so it stays. The
editor runs none of these checks, so a stored page, a revision or an archive can hold such a table, in today's
backend and in the core. A table 1,001 columns wide as the editor makes one meets today's checks first (its
column widths), not the core's own. What the core does with any of them now (`holds_oversized_table` measures
them):

- The agent export (`knowledge_export`) succeeds. When a stored page holds such a table, its Markdown is built
  straight from its blocks, as a revision's is, so nothing is lost and nothing is written. Today's backend
  fails the whole export. A stored page that today's checks refuse for anything else still fails it, so an
  archive never holds a page that would stop a restore part way.
- Restoring a page from an archive (`knowledge_restore`) refuses with "\"<title>\" has a table with more than
  1,000 columns, 1,000 rows or 10,000 cells, so it was not restored. Split the table into smaller ones where the
  archive came from, export again and restore the new archive", before the page is made or changed.
- The device kit (`hub/public/agent/atlas-knowledge.mjs`) measures every page of an archive the same way (its
  blocks, or the `atlas-block` fences and pipe tables of a Markdown-only page) before it restores the first one,
  and on a dry run. So an archive is never left part restored for this reason. The kit says "... so nothing was
  restored ...".
- A workspace import (`workspace_import`) names the page and imports nothing: it already runs in one write.
- Restoring an old revision of a page, from the page's history (`docs:restore`) or as an agent (`doc_restore`),
  when the table is what refuses it (access and a stale revision keep their own refusals), says "This revision of \"<title>\" has a table with more than 1,000 columns, 1,000 rows or 10,000 cells, so it
  cannot be restored as it is. Copy what you need from it into the page instead".
- Writing a table wider than 1,000 grid columns as blocks gets "A table is wider than 1,000 columns, spans
  counted. Split it into narrower tables". Today's checks of each block run first and keep their messages, so a
  single span past 1,000 still gets "Invalid table cell span", as today's backend says. Today's later checks of
  the whole page do not: a page with such a table and also a block the schema refuses gets the width message,
  where today's backend names the block. Both refuse it.

The page itself still opens and edits in the editor. An agent's `doc_write` that appends to such a page is still
refused by today's checks, as in today's backend. The kit is served by whichever backend serves the hub, so a hub
built from this tree refuses such an archive even against today's backend, which would restore its pages up to
the first such table and then stop. That is deliberate: os.krnl.studio serves its own deployed kit until the
cutover, and an archive the kit lets through must restore into the core after it.

## 16 Dec 2026 · The core's own agent API fields and actions

Written down here by the wave 2 core lead, so that each entry in `tools/side-by-side/gate/known.json` points
at a decision. `known.json` files all three calls under KOB-187, but the work came from elsewhere: `expect` and
`dedupe_key` with the connectors integration (commits `ad98ecedf` and `7a434cf4c`), `schemaHash` and
`schema_hash` with its sign-off review (`fd2730cb5`), and the Intelligent UI actions with Phase 2B (`907d129ab`
and `05132a8f8`). The doorbell actions have their own entry (3 Dec). Each is additive: a caller that does not
use it gets today's behaviour, though `db_schema` always carries the extra field.

- `db_schema` answers with `schemaHash`, a hash of the database's properties. `db_rows_update` takes it back as
  `schema_hash` and refuses the update with `conflict` if a property was added, removed or changed since, so an
  agent never writes values against a schema it has not read (`functions/database_agent.rs`).
- An edit in `db_rows_update` may carry `expect`, the cell values the agent read. If any row no longer holds
  them the whole update is refused with `conflict` and nothing is written. Because of it, the refusal of an
  unknown edit field lists `expect` among the fields an edit takes.
- `post` takes an optional `dedupe_key`, so a connector that retries does not post the same message twice.
- The Intelligent UI actions `ui_page_create`, `ui_page_update`, `ui_page_get`, `ui_page_list`,
  `ui_widget_save`, `ui_widget_get`, `ui_widget_list` and `template_install` (`agent_api/ui.rs`), and the
  doorbell actions of 3 Dec. They appear in the "Unknown action" refusal's list of known actions, which is why
  that refusal differs from today's.

## 16 Dec 2026 · Data fixes the TypeScript backend does not have

Fixed in the core by the 11 Dec bug fixes (merge train E), with the TypeScript backend left as it is because
it is legacy (AGENTS.md). Decided by the train's lead while the owner was away, for his review. Each answers
differently from `main` only on data that `main` mishandles:

- Folders and views whose `order` is missing sort after those that have one, where the TypeScript sort leaves
  them wherever its comparison happens to. A new folder, and the folders a removed one leaves behind, take
  orders past the largest one there, not after the last sibling (`functions/folders.rs` `next_order`).
- A board too deeply nested to read is found by its name in search, and its text is left out, where the
  TypeScript search fails as a whole (`knowledge/search.rs`).
- A copy of database rows that is refused part way (a parent gone, too many files, the storage limit) leaves
  nothing behind, where the TypeScript keeps the rows it had copied (`database_row_copies.rs`).
- The stale-issue digest finds yesterday's digest however full the owner's inbox is, where the TypeScript gives
  up after their 500 oldest open items (`issue_aging.rs`).
- An issue numbered past what JSON holds exactly is left out when the next issue number is chosen
  (`krnl-store/src/numbers.rs`).

## 11 Dec 2026 · A hosted core's deep health check reads its own configuration

Before os.krnl.studio moves onto `krnl-serve`, `/api/health?deep=1` on a hosted core lists the problems in
its configuration, as the TypeScript one does (`hub/server/configCheck.ts`), and answers 503 with `ok: false`
until they are fixed (`krnl-api/src/functions/config_check.rs`). A local core still lists nothing (21 Nov,
"desktop health checks the local store"). The core checks only what it reads and starts without: the public
address (`ATLAS_PUBLIC_URL`, set and https, as remote MCP needs it), what's true?'s key, secret and origin,
what changed?'s key (since 16 Dec: "A hosted core seals what changed? links with the legacy key"), the origins
a project may link to, and the dev mode keys. It does not ask the what changed? and what's true? services
whether they answer, and it says "send events" where the TypeScript says "sign in", since the core
does not sign people in to what's true? today. Left out, as the core never needs them: the other "is not set"
checks (krnl-serve will not start without what it needs), the what changed? origin and secret pair and the
shared secret check (the core does not hand people off to what changed?), the production and preview split
(every hosted core counts as production), `WHATS_TRUE_ENCRYPTION_KEY` being unset (the core only opens
links the TypeScript backend sealed with it), and `WHAT_CHANGED_ENCRYPTION_KEY` being unset (keeping what changed?
links is decision D4 in docs/cutover.md). If what's true? sign-in moves to the core, its checks come back
with it. This replaces the 21 Nov entry's "returns an empty configuration list" for a hosted core.

## 3 Dec 2026 · A cloud agent can have a doorbell

Asked for by the owner on 3 Dec 2026, for his review in the PR that adds it. `main` has no doorbell: a
cloud agent hears of a mention or an assigned issue only when it next checks in. In the core an agent
can leave an https address and a Standard Webhooks secret (`agent_wake_set`), and when it is addressed
and nothing here can start it, KRNL OS sends a signed call with ids only
(`krnl/crates/krnl-api/src/functions/agent_wakes.rs`). The three tools are the core's own, like the
Intelligent UI's.

This is the second place the core calls an address someone typed, so, like link previews and unlike
the outbound calls of 21 Nov, it keeps to public addresses: checked when the doorbell is set and looked
up again before each call. The client then resolves the name once more, so a name that changes its
address between the two lookups is not caught; the call carries no secret beyond its signature and
nothing a member could not already read. The row holds a secret, sealed with the device's key, so it
never syncs (`Table::is_local`) and rings from the device where it was set.

## 22 Nov 2026 · Cross-audience moves copy page settings

The signed KOB-466 move copies the live document, title, icon, typeface, document type,
tags, review due date and source metadata to the new page. A page in review stays in
review. Approval belongs to the original revision and audience, so the destination
starts in draft. A successor moving in the same subtree is remapped to its new ID.
A successor outside the subtree stays in the old audience. A page superseded by
such a successor starts in draft.

The new page has fresh creation, revision and edit metadata. Import baselines and
archive provenance describe the old page. A move that carries a source key runs at
the workspace authority so imports can continue to find the moved page.

## 22 Nov 2026 · Shared source imports use the workspace authority

The sync plan for KOB-464 serializes each workspace and source at its active authority.
A shared device that cannot reach the authority receives an unavailable response. A source
retry returns the canonical page at its unedited baseline. A conflicting candidate with
a different source hash is saved as an editable draft under the authorised destination,
with its ID returned in the conflict. The draft carries its origin as recovery metadata.

On the next authorised import of a legacy duplicate source, the authority keeps the
oldest page as canonical, breaking creation-time ties by row ID. It frees the lookup key
on the other pages and keeps their content, IDs, history and original audience. The
standalone and hosted source import contract continues to apply outside shared workspaces.

## 21 Nov 2026: restore normalizes managed destinations before mapping

Decided for KOB-437 after review. Both restore implementations normalize route names
and dot segments before writing placeholders or resolving claims. The Links walk keeps
document order. A mapped archived target can be resolved with ordinary Docs access when
its recorded provenance names the archive page and workspace being mapped.

## 21 Nov 2026: product credentials belong to the device that holds them

Decided in the v0.2 sync plan (m-sync-link-credential), revising D5. The encrypted profile
holds a random sealing key and the `productCredentials` table. A Docs credential is sealed
to the link, project, product and origin. Native links carry a non-secret `credentialMode`
that lets a replica configure the same product locally. Older imported links retain their
unlink flow. A device that has not enrolled keeps the existing unconfigured
responses unless it already has a usable local credential or an explicitly
configured legacy key. The Docs actions and tools report when a shared device
needs a token. Hosted provisioning remains governed by D4.

On upgrade the migration moves live credentials and token IDs out of shared rows and
removes those fields from legacy outbound operations. A readable legacy credential stays
available locally. A sealed credential needs its original key. Old prototype batches
follow the v2 reseed requirement. The Releases library can open device-sealed credentials.
The release-link writers and callers switch to the local table in R5.

## 21 Nov 2026: native clock continuations use creation time and row ID

Decided for KOB-425. The encrypted `databaseRefreshCursorLocal` table records the last
row ID for its marker's generation. The marker's timestamp and this ID identify the
last processed row. An upgraded timestamp-only continuation replays the full boundary
timestamp once. Recovery schedules a missing continuation from the committed marker
and cursor when the scheduler starts or performs its periodic check.

## 21 Nov 2026: legacy form URLs may have only a lookup hash

Decided for m-sync-form-token after review. The encrypted local publication accepts an
absent token when the old row retained a valid hash. Public requests still prove the token
by hashing it. The list can show a token only when this profile knows it. An explicit
regenerate creates a replacement local link even while the form is disabled.

## 21 Nov 2026: credential migration follows the local reader

Decided for m-sync-link-credential after review. A readable legacy Docs credential is
resealed with the device key on its first authenticated use. Native accepts the same
base64 key encodings as the hosted writer. Link creation checks its original link again
before saving, so a peer's arriving link remains intact. Releases keeps its legacy
reader and row shape until R5 can switch the reader and remove the inline fields in one
migration.

## 21 Nov 2026: archive restore revisions hold placeholders

Decided in the v0.2 sync plan (KOB-437). Content commits inert `#attachment-unavailable`
and `#document-unavailable` destinations in Markdown and blocks. Links receives the original
archive again and resolves those destinations against the live target and its exclusive
attachment claim. Managed IDs are decoded once before lookup. This also covers URLs with
line terminators in their query or fragment.

Both cores check the committed upload metadata and digest. Native also hashes the
destination's stored chunks in the Links transaction. The hosted mutation interface
exposes the upload's verified digest and metadata. Direct verification of the hosted
backing object needs a storage engine hook.

## 21 Nov 2026: a form's public link belongs to its publishing device

Decided in the v0.2 sync plan (m-sync-form-token). Native stores the token and its hash in
`databaseFormPublications` in the encrypted profile database. The form row carries its definition,
publisher and enabled state. An authorized list adds the local token, and the public endpoint uses the
local hash index. Publication and its local secret commit together. Disabling keeps the local token
for re-enabling, and deleting the form removes it. A non-secret publication ID makes the previous
link stop serving once it sees that another device has republished the form.

The migration moves existing token pairs and removes their fields from both rows and the outbound
operation log. A profile without a usable pair can publish again to create a local link. Already
sealed prototype batches follow the v2 reseed requirement.

## 21 Nov 2026: workspace owners can purge retained native file orphans

Decided for m-sweep-sync-claim. `filesAccess:listRetainedOrphans` lists unclaimed metadata
in the enrolled workspace for its human owner. `filesAccess:purgeRetainedOrphan` checks
the owner, workspace and all live and kept claims again in the same transaction as deleting
the metadata and bytes. Quota follows the metadata removal. Automatic sweep retains shared
orphans.

## 21 Nov 2026: v2 bootstrap and controls extend the signed membership graph

Decided for KOB-445, KOB-446, KOB-450 and KOB-510. Existing membership entries keep their
v1 postcard bytes, signatures and genesis hash. Native controls use format 2 with a separate
postcard body inside the existing envelope. The founding device pins the app workspace, full import
origin, baseline hash and protocol floor. Each subsequent control names the exact preceding
control and is signed by its pinned authority. Valid competing successors block shared actions
at their common predecessor.

Principal bindings are unique in both directions. Grants attach to the membership admission
that authorized them. A loss of scope rights advances the scope epoch. Each signed cut pins
the exact retained sequence and hash, with zero/zero denoting an empty prefix. Authority
starts at epoch one, and each handoff must be signed by the retiring device and name an
enrolled successor at the next epoch. The authority ledger enforces its local drain and
retirement before signing. The reader blocks activation on an unsupported required format.

## 21 Nov 2026: the native title bar follows the app's appearance setting

Decided in the KOB-187 UI walk. Light and Dark set the native app appearance along with the
page colours. System clears the native override so the operating system can drive both.
Only the desktop windows on the launched loopback origin may call the appearance command.
Open desktop windows on that origin also follow each other's saved appearance changes.

## 21 Nov 2026: the macOS application menu opens workspace settings

Decided in the KOB-187 UI walk. Settings in the macOS application menu and Command-comma open
the current workspace's Settings in the focused window. The Help menu opens the existing
command menu. The native menu sends these actions to the same React shell that the hosted app uses.
Settings opens only when the current window has no open modal.

## 21 Nov 2026: the core runs scheduled jobs in process

TypeScript's cron-protected `/api/jobs` runs housekeeping, due jobs, the release feed sweep and the
digests (`hub/server/handler.ts:415-436`). The core starts its scheduler when the local server starts
(`krnl/crates/krnl-api/src/lib.rs:543-550`). The scheduler runs due jobs and its own five-minute pass
for upload cleanup, the file sweep, job cleanup, the release feed sweep, digests and move-in
(`krnl/crates/krnl-api/src/scheduler.rs:154-165,425-453`,
`krnl/crates/krnl-api/src/functions/mod.rs:311-320`). This keeps local jobs running from the desktop
process without a hosted cron request. The hosted pass also purges RPC rate-limit rows and write
receipts.

## 21 Nov 2026: outside calls are not limited to public addresses

Decided by the orchestrator after the security review of the KOB-187 ports.

The security review asked whether the core's outbound client
(`krnl/crates/krnl-api/src/outbound.rs`) should refuse a host that resolves to a private or loopback
address, as link previews do (`functions/link_preview.rs`, `public_address`). It does not, and that is
the same as `main`, whose `fetch` has no such check. Every host the client calls is either fixed in the
code (`api.github.com`, `github.com`, `docs.google.com` and the `googleusercontent.com` hosts a sheet
redirects to) or on a list the deployment sets (`WHATS_TRUE_ORIGINS`, `WHAT_CHANGED_ORIGINS`), checked
at every send. Nobody can type a URL into it. A self-hosted what's true? or what changed? on a private
network is a setup the lists exist for, and a check for public addresses would refuse it. Link previews,
the one place that fetches an address someone typed, keep their own check and their own client.

## 21 Nov 2026: native v2 transport acknowledges durable framed progress

Decided for KOB-462. Native v2 uses separate `krnl/sync/2`, `krnl/join/2`, and
`krnl/pair/2` ALPNs. Each frame uses a four-byte big-endian length, a checked format byte,
and a postcard record. A pull is one direction. It interleaves authorized history, inventory
and exact-hash proof requests and ends with an explicit continuation. The sender advances
its history cursor after the receiver acknowledges encrypted staging or a durable commit.
Exact commit receipts cover a final ACK lost after application. Exact-hash proof fragments
also keep their next byte offset in an encrypted `proof-stage/2` setting after staging.

Frame and bidirectional round ceilings are 256 KiB and 8 MiB. A round carries up to 512
data records. One endpoint lease per peer and four per core also cover admission connections.
An in-flight blocking commit keeps its lease through cancellation. Staging uses the sync
database's 64 MiB per-peer and 256 MiB per-core limits. A logical item is capped at 64 MiB
less 64 KiB to leave space for fragment overhead. A larger item receives an explicit refusal
that can be acknowledged. A partial item finishes before the turn advances, which bounds
staged work across routes. The attachment route has a handler seam for A13.

## 21 Nov 2026: native v2 repair replays eligible creation and field history

Decided for KOB-398, KOB-435, KOB-449 and KOB-509 after review. This supersedes the first
v2 field-reducer decision below. Admitted edits and tombstones wait in the encrypted journal
until their origin has a creation marker. A verified baseline can also establish an origin
with a tombstone. Competing creations or inconsistent creation times for one origin hide
the row and retain all contributions for repair.

The reducer reconstructs the shared body from eligible fields and cells. Device-local
projections are rebuilt from dirty rows. The comparison uses canonical body bytes and the
SQLite creation column, preserving a winning signed zero and keeping a losing edit silent.
The journal transaction advances a persisted v2 HLC watermark that the store reads on open.

## 21 Nov 2026: native v2 repair records effective batch eligibility

Decided for KOB-398 and KOB-447. The sync host submits the verdict for each exact batch
hash after verifying the signed cut or fork proof. The app store can record an exclusion
before the batch arrives. Restoring eligibility removes the active exclusion and preserves
both decisions in the local, monotonic repair audit.

A repair transaction commits the eligibility changes, audit, affected rows and dirty keys
together. It reuses the receive reducer and keeps local, baseline and surviving batch
contributions. SQLite updates the existing row and search indexes. Old and new typed parent
links identify dependency work, including when an absent row changes between a wait,
tombstone and quarantine. Repeat verdicts return without generating new audit or dirty work.
The sync host uses the effective row state and pending dirty keys to recheck dependencies
and publish invalidations after commit.

## 21 Nov 2026: native v2 decoders check record versions and JSON keys

Decided for KOB-445, KOB-449 and KOB-510 after review. Each native scope, import or row
origin, placement, operation, row mutation, batch provenance and apply receipt encodes as
`[2, data]`. Every decoder checks the tag, including for embedded records. The operation ID
tuple retains its numeric format tag and includes the versioned row origin. The vectors pin
the corrected format before v2 networking is enabled.

A wire set value must have unique object keys at every depth. Placement requires both
`before` and `after` keys, with JSON null representing a side without a scope.

## 21 Nov 2026: native v2 capture and apply commit with the app rows

Decided for KOB-398, KOB-447 and KOB-509. Capture starts when a profile binds an enrolled
device explicitly. Each SQLCipher outbox transaction has a random 128-bit ID and monotonic
local sequence. Its versioned row records retain ordered operations, the first before image,
and the last after image. The images stay local. The sender uses them to resolve scope and
select permitted fields. Kept promotions use verified import origins and fixed baseline
clocks. Explicit projection writes track app rows and indexes silently in both change logs.

An admitted batch commits its receipt, operation links, row updates and dirty keys together.
Every signed batch hash keeps its own links, including when another contribution has the same
operation ID. Local and authorized baseline contributions have independent provenance.
Eligibility keeps each operation with at least one surviving contribution. The store indexes
batch exclusions and typed parent links for repair. Dirty keys have monotonic generations so
an earlier acknowledgement cannot clear later work. The named migration runs on first v2 use.

## 21 Nov 2026: native v2 baseline pages resume against one signed manifest

Decided for KOB-435, KOB-509 and KOB-510. The signed baseline pin covers the canonical JSON
manifest, its typed workspace, the full import digest and plan when present, and the ordered
SHA-256 page commitments. The sync host supplies SHA-256 and verifies the signed pin. Each
versioned page has up to 512 rows in typed-row order. An imported row carries the pinned
import origin. A legacy row carries the manifest digest as its creation origin.

The source reads normalized live columns and cells, including explicit null, and carries
known deletions as baseline tombstones. The caller supplies the allowed fields and verified
import provenance. The source records its legacy-log head in the same snapshot and checks
it before applying pages or enabling capture. A changed source requires a fresh verified
seed. Applying a page commits its contributions, materialized rows and next-page cursor
together. The replica requires the complete manifest and its live workspace before activation.
Original history remains available for native audit and sign-in adoption.

## 21 Nov 2026: native onboarding binds sign-in after the baseline and user row arrive

Decided for KOB-446 and KOB-510. Native join, pairing and recovery share a version-2
welcome carrying workspace genesis and row, signed person and row, the baseline commitment,
and explicit null or the full import digest and plan. The welcome is checked against the
combined retained and incoming signed graph. A local import must prove the same digest and
plan. A retained removal, conflicting signed policy or explicit local sign-in conflict blocks
activation.

The SQLCipher sync setting `onboarding/2` pins these fields before retaining the log. A
second phase records that the onboarding log is complete. The complete baseline and
eligible live workspace and user rows are prerequisites for activating capture and binding
the local sign-in in a single app-store transaction. A restart can retry either stage. The
host holds the profile lock for journal and log changes and gates shared writes on active
onboarding.

## 21 Nov 2026: native kept promotion follows eligible history

Decided for KOB-398, KOB-447 and KOB-509. A cut can remove the only creation that made
a kept row visible. Its origin remains as audit evidence, and the verified kept copy can
be promoted again. Eligible creations, conflicts and tombstones still block promotion,
including a tombstone with verified provenance whose creation was cut separately.

## 21 Nov 2026: native authority commands commit fences and receipts together

Decided for KOB-385, KOB-386, KOB-448 and the shared integration races. The opt-in
`sync/004-authority-ledger-v2` migration stores authority epochs by signed workspace
genesis, resource generations by semantic key, and committed receipts by 128-bit request ID.
The request binds the current epoch, authenticated claimant and canonical SHA-256 intent.
The authority commits the fence transition, app rows and reply in one SQLCipher transaction.

Redeeming a reservation grants a launch only on the first committed start. A retry returns
the receipt for recovery. A started reservation stays fenced until the host has confirmed a
stop or a definitive outcome. Drain refuses new claims and short controlled writes, and lets
existing reservations settle. Retirement fixes one successor and requires every held resource
to finish. The host signs the enrolled successor only after this transaction commits. The
signed-principal and normal API authorization checks run through the host in the same app
snapshot, and standalone mutations keep their existing entry points.

## 21 Nov 2026: marks on inline nodes and null attributes are kept in the Yjs encoding

Decided by the orchestrator for KOB-365.

In y-prosemirror 1.3.7 (`src/plugins/sync-plugin.js`), `createTypeFromElementNode` writes an
element's non-null attributes and omits its marks. `updateYFragment` removes attributes set to
null. The TypeScript backend stores ProseMirror JSON, which keeps both values.

The core stores each element mark as a Y.XmlElement attribute named `_mark_` plus the key from
`marks_to_attributes`, including any `--hash` suffix, with the same value used for a text mark.
The reader decodes those attributes as marks and checks them against the schema. The writer sets
and removes them in place. A node attribute set to null is stored as an explicit Yjs null when
its schema default differs from null. A null value with a null default is omitted as before.
Pages without either feature are stored exactly as before.

## 21 Nov 2026: legacy sync changes with U+0000 keys

Decided in the KOB-187 review. The hosted store rejects U+0000 in object keys. On native upgrade
and sync replay, drop each legacy object entry whose key contains U+0000, at any depth, and apply
the rest of the value at the original change's clock. A change whose field name contains U+0000
cannot address a field and is excluded from the merge. Warnings identify the table, row and
field. The original log and signed batches retain their original values. Tombstones always
delete their row, regardless of any value they carry.

## 21 Nov 2026: document metadata replay preserves the last valid common value

Decided for KOB-465. Concurrent resolutions can have a common frontier that still contains
a conflict. The native reducer walks back through that frontier to its last agreed value.
A superseded status and its successor are validated together. If concurrent intents make
the pair invalid, the reducer retains both candidates and publishes the last valid common
pair until an explicit resolution. The v1 intent format is unchanged.

## 21 Nov 2026: Google Sheets redirects return from their headers

On `main`, Google Sheets checks the status from the headers and reads up to 20 MB only for a
successful response (`hub/server/googleSheets.ts:83-110`). In the core a redirect returns from its
headers with an empty body (`krnl/crates/krnl-api/src/outbound.rs:524-535`). Sheets also selects
success-only body buffering with the 20 MB cap
(`krnl/crates/krnl-api/src/functions/google_sheets.rs:234-255`,
`krnl/crates/krnl-api/src/outbound.rs:537-545`). Both can act on the status and redirect location
without waiting for the response body.

## 2026-11-21 · Member-device public ingress (KOB-187)

A designated member device can explicitly bind an ingress-only Unix socket for one configured HTTPS
hostname and workspace. A supervised named Cloudflare Tunnel forwards to that socket. The public
listener checks the raw host, method and path, accepts a single connector-supplied client address,
and bounds request volume, concurrency, size and duration before serving forms. Cloudflare terminates
browser HTTPS. The native listener uses the local store and sends no request to KRNL OS's hosted
application. H3 owns activation and withdrawal of the enrolled home profile.

## 2026-11-21 · Member-device form links (KOB-187)

The native ingress serves the existing form controller at the exact single-token path, keyed by the
ingress address and scoped to the configured workspace on every lookup and write. The current
single-device build adds the configured HTTPS URL to its authorised Forms list while the home profile
is attached. Hosted links and the native app's unconfigured loopback links retain their existing
behaviour. A14 adds device-local publication ownership for synced profiles. Moving publication to
another device requires republishing with a new token.

## 21 Nov 2026: shared work queue attempts reserve their working revision

Decided for KOB-448. Shared work queue mutations run at the workspace authority.
The attempt reservation uses the issue ID and the resulting working revision.
The receipt key uses the authenticated member, issue, requested revision and
operation. Its digest also binds the payload. Agent issue claims supply the same
revision as the human API and send the claim as its own mutation. Submission,
review and recovery check the current revision in the same transaction.

A run-authenticated claim binds the verified run for the same worker and issue.
A human can request `startAgent: true` for the issue's assigned agent. The
authority makes the attempt and its queued run in one transaction and returns the
same run ID on retry. The attempt uses the existing job `runId` field. Its run
must match the verified credential at submission. Review or recovery can cancel
an unstarted associated run and retire its reservation in the same transaction.
A redeemed run needs confirmed stop before review or recovery can proceed.

## 21 Nov 2026: imported open work queue snapshots stay inert

A workspace export can be followed by hosted claims, recoveries and completions.
Without a source cutover, native import keeps queued, working and in-review job
fields under `issues.workQueue`. Native cannot claim or recover these snapshots.
A locally configured job uses the usual queue rules.

## 21 Nov 2026: shared run claims require an authority fence before launch

Decided for KOB-385 and KOB-386. The enabled profile's activated local authority
handles runner commands in the app write transaction. A shared poll supplies the
authority epoch and current run generation. A claim supplies both and a 128-bit
nonce, and returns a reservation fence. The authenticated device key and nonce
bind the claimant. A retry returns the recorded claim.

Shared `run_update` accepts `requestId`, `nonce` and `fence`. The `redeem`
operation returns `mayStart: true`, the frozen prompt and credentials once. A
redeem replay and the `recover` operation supply no launch permit. A terminal
report confirms `stopped: true` and supplies the release credential for a foreign
hold. Only reservations that never redeemed can time out into a new claim.
Fences and receipts stay in the encrypted R1 ledger under the `run:<agent>:<run>`
resource namespace.

An agent host move uses `authority: { requestId, expectedHostId }`. It checks
the authority's active holds in the same write transaction. The host installs
the signed pin and forwards other devices' authorized commands in H2. R3
uses the redemption permit before spawning. Standalone runner calls retain
their current contract.

## 21 Nov 2026: the desktop links and imports with a GitHub user token

Decided in KOB-187, plan G2. The owner or admin uses their local GitHub user credential to list
installations and repositories. Linking and each issue import batch prove repository access before
fetching and again before committing. The desktop claims an installation when a repository first
links and rejects an installation claimed by another workspace. Single-device writes use the
existing repository and issue helpers. Sync authority integration (R7) is pending. New native
links start with automatic issue movement off while GitHub activity polling is pending (G3).

## 21 Nov 2026: the desktop confirms GitHub sign-in through Device Flow

Decided in KOB-187, plan G1. A desktop build with the KRNL GitHub App's public Client ID lets a
workspace owner or admin request a code. The app opens GitHub in the default browser and asks
the person to confirm the account it verified with GitHub before saving the rotating token pair
in the system keychain for the local profile. Renewal is serialised with account replacement and
disconnect. An uncertain renewal requires a fresh sign-in. The hosted installation callback
and installation-token flow continue to use their existing configuration.

## 21 Nov 2026: the desktop GitHub webhook is disabled

KOB-187 decision D1 keeps the hosted callback and webhook in the headless core for parity.
The desktop setup route redirects home and its webhook returns 503. The loopback desktop uses
Device Flow for user approval and will use polling for GitHub activity (plan G3 and decision D2).
The agent GitHub tools that fetch from GitHub still require the hosted App configuration, so a
device key or a run cannot borrow a person's GitHub sign-in.

## 21 Nov 2026: Linux desktop deletion asks polkit for administrator authentication

The Linux shell extends native deletion reauthentication to an active local desktop session.
It uses the root-managed `studio.krnl.os.delete-local-data` polkit action and requires a fresh
administrator challenge. Without the policy or a session agent, both schedules stay blocked.
The same profile-bound proof and deletion schedules apply on macOS and Linux. See
[Linux deletion authentication](../docs/linux-deletion-auth.md) for package setup and checks.

## 21 Nov 2026: native issue assignments and former numbers survive settlement

Decided for KOB-187. Settlement retains the original issued assignment and records former
numbers in the indexed move history. A later winning claim can restore its original number.
An unambiguous former bare key redirects, and a competing bare key resolves to its winner.
Qualified aliases keep reaching their issue through the usual visibility check.

Native agent reads, GitHub ingestion and the key query share the same bare-key resolver.
A shared issue move allocates from a destination block and records the destination claim.
Standalone moves keep using the project counter.

## 21 Nov 2026: native GitHub preflight preserves release work and live installations

Decided for KOB-187. Preflight keeps the oldest repository row ID. A duplicate repository
under different installations requires evidence from the connecting person's authenticated
installation listing. The authority updates the canonical row to that installation and uses
the verified repository metadata, so an uninstall of the previous installation leaves it live.

Feeds for the same product keep the canonical feed's mode and the most recent result. Queue
and send IDs remain stable. Pending tries honour recorded send holds and older queue leases
during the merge. The merge and the authority receipt commit together.

## 21 Nov 2026: shared release sends require a committed start receipt

Decided for m-releases-device-races, m-sync-feed-queue-local and m-sync-one-row-tables.
The workspace authority creates or updates the feed by repository row and product ID.
The local queue commits the project fence and send receipt before outbound I/O.
A definitive response settles that fence once. A timed-out, interrupted or otherwise
indeterminate send keeps its reservation and needs reconciliation. The old lease
deadline does not authorise a second outbound call.

The authority's local queue retains D9's capacity and retry behavior for settled
failures. The signed-policy host records the authority's display name under
`releaseFeeds:authority:<workspace ID>`. Replicas display that name and leave the
queue untouched when asked to retry. H2 supplies the authenticated delivery adapter
and must reconcile queued work before an authority handoff.

## 21 Nov 2026: kept databases move in while the core serves (KOB-500)

Hosted reads its database tables directly. The desktop starts serving health and the UI while
its scheduler promotes legacy imports. Queries can find a kept database and its rows once their
transaction commits. The promotion reads bounded pages inside that transaction, so a query
cannot see a newly promoted database before its rows and views arrive.

## 21 Nov 2026: GitHub setup follows the native sign-in (KOB-187)

Hosted checks the browser's active WorkOS session. The core uses the running app's launch
token and local sign-in binding to constrain the browser proof. Restarting the app or replacing
the binding invalidates the proof. The callback checks the binding again when it saves the
installation.

## 21 Nov 2026: shared release link changes and purges use the project reservation

Decided for m-releases-device-races. The enrolled profile uses the verified baseline
workspace row and current authority ledger. A link change reserves
`release-project/2/<project ID>` and keeps its local lease under
`whatChanged:lease:<project ID>` in encrypted metadata. The reservation is cleared
after the link write. D4 leaves shared unlink as a local mutation and manual linking
uses a read-only product check.

Project and workspace purge inspect the same reservation and legacy pending sends in
their admission transaction. A send with an unknown outcome continues to hold deletion
after its old timer expires. Shared link writers put sealed credentials in the existing
local product table and publish link metadata. Configured single-device flows retain
their existing behavior.

## 21 Nov 2026: native database projection work records its dependency and cursor

Decided for KOB-424. The encrypted `databaseProjectionSchemaLocal` table records the
last processed schema and saved-view configuration. An incoming row edit can dirty
its database through a parent link. The fingerprint lets that marker use the row
refresh path once the schema is current.

The `databaseProjectionCursorLocal` table records the affected database and the last
processed row. Schema refreshes cover relation dependencies even when every relation
cell is empty. The host can advance the dirty generation across transactions and only
acknowledges it after all affected rows are current. Computed filters and sorts check
their own database dependencies.

## 21 Nov 2026: kept database relation indexes rebuild in pages

Decided for KOB-423 and KOB-509. The encrypted `databases.timeRefresh` note carries
the last relation-backfill row's creation time and ID. A verified database with
relation properties advances that cursor in batches of 200 rows. The note records
`edgeRowsDone` if verified duplicate archive copies need another cleanup page.
Each cleanup page consumes up to 200 copies. Clock work starts after cleanup.

A confirmed target tombstone removes the stale source cell entry and reverse edge.
A full accepted relation cell establishes the available slots for reciprocal replay.
An unresolved typed target keeps its reverse index entry so arrival can wake the source.

## 21 Nov 2026: verified import plan 2 recognizes the archive's link namespace

Decided for KOB-398, KOB-399 and KOB-510. Native treats supersession and archive-group
links as historical references. The archive must still contain structural parents.
Version 1 workspace archives carry no source URL, so absolute app routes belong to
`os.krnl.studio`. The importer also checks local routes and explicit `atlas:` links.
Literal code and ordinary external links retain their original text. The same
destination filter applies to the kept editor payloads.

The import plan version is 2. Both devices must attest the same plan before accepting
a shared import. Local profiles can continue to use their previously imported rows.

## 21 Nov 2026: a native terminal is published after target exec succeeds

Decided in KOB-396. The kit receives the target's exec result directly for pipe runs
and through a helper in a systemd scope. Native runs use the helper inside their
terminal, including without a scope. The daemon publishes the terminal only after the
target's positive reply. If startup cannot be verified, the launch record preserves
the hold.

## 21 Nov 2026: native run links follow the current parent and mentions keep their sources

Decided for KOB-387 and KOB-497. Shared run links stay in admitted history. Local
lookups join against live queued or running parents before applying the scan limit.
Missing, terminal and tombstoned parents hide their links. Repair that restores an
active parent makes the same links visible again.

A shared run carries one immutable `syncMentionV1:` field for each source message
or issue comment activity ID. The initial source has its own marker. Claim assembly
sorts the source IDs and keeps the existing 40,000 UTF-16 unit limit. The authority
freezes the included IDs. Overflow and late fragments each get a follow-up, with a
per-source receipt on the original run. The authority writes the follow-up and
its receipt together. Standalone runs use the existing prompt and link behavior.

## 21 Nov 2026: native source activation and shared outbox recovery

Decided for KOB-445. The encrypted sync database journals the source bootstrap before
the app-store transaction and publishes it only after the signed baseline and capture
commit. A restart discards an uncommitted bootstrap so the source can take a fresh
snapshot. An outbound intent binds the retained envelopes to their exact local app
operations before publishing heads. Signed cuts retract those operations on the author
and on receiving devices. A rotation with unchanged edit grants keeps historical streams
eligible, subject to signed cuts and fork proofs.

Shared app commits validate their scoped wire mutations in the app transaction and retain
that plan for the sealer. Writes over the encoded batch or staging budget fail atomically
on a native shared profile. A reciprocal row page and its holder must both pass admission
in the same scope before either materializes. Changing a database view's visibility in a
shared profile replaces the view ID. Publication creates a shared row and withdrawal
deletes the shared row while creating a personal row for the member making the change.
Saved document links resolve previous IDs through opaque aliases after the usual database
and view checks.

## 21 Nov 2026: native file references use both loopback hostnames

KOB-443 applies the native server's host check to file links in pages and revisions.
Both `localhost` and `127.0.0.1` are valid over HTTP on the app's bound port. The
hosted backend recognises only its configured origin. Both accept durable
`atlas://file/…` references.

## 21 Nov 2026: native attachment manifests bind the admitted claim and digest

Decided for KOB-349, KOB-437 and m-sweep-sync-claim. Format 2 signs canonical JSON
with the attachment manifest purpose prefix. It binds the workspace, scoped epoch,
typed storage and claim IDs, authorizing frontier, byte count and SHA-256. The sender
and recipient need a current signed read grant. The host resolves the claim separately
and checks the same scope before serving or staging a part.

Parts are 240 KiB except for the final part. The encrypted app database stages
contiguous parts before atomically publishing the verified bytes and storage row.
A staged transfer resumes at its committed byte offset. Provisional attachments reserve
at most 256 MiB and 1,024 records in the app database. S7's transport budgets apply
independently. The iroh handler is wired by S7. Existing local storage can supply a
manifest by streaming and hashing its stored bytes.

## 21 Nov 2026: native document edits append scoped intents

Decided for KOB-465 and KOB-466. A shared page carries immutable `syncMetadataV1:`
and `syncPlacementV1:` columns keyed by the existing intent digest. Metadata starts
from the current eligible shared fields for that row incarnation. The native write
checks a SHA-256 token for the checkpoint and its sorted heads in the transaction.
Only a document editor can read conflict candidates or submit a resolution. Shared
successor links require the same effective location. Shared moves use the sync host's
signed location resolver and replay placements as one parent and folder pair.

A move to another audience creates fresh IDs and commits source tombstones and
destination rows together. The sender routes each to its own scope. Files and
managed links require reference remapping before they can move across audiences.
The writer refuses those moves before committing a change. Placement replay reads
at most 2,048 pages per project.

## 21 Nov 2026: native formula clocks use a device-local generation

Decided for KOB-425. The local `databaseRefreshLocal` row keeps the generation, due
time and page cursor. The migration upgrades one pending legacy job per database
and cancels duplicates. It retains the furthest valid page of the round the legacy
row selected, or the newest local round when there is no matching job. Queued jobs
run only for their current local generation and cursor. A deleted database keeps
its last generation so an old job cannot match a later restoration. The native
row's `timeRefreshAt` remains a local compatibility field. The migration removes
legacy journal entries for that field. Formula refreshes and their next jobs
create no outbound operations.

## 21 Nov 2026: native issue number claims and aliases survive offline overlap

Decided for KOB-187 and the issue numbering design in Architecture §4. Shared projects
carry one `issueNumberBlockV2:<device hex>:<HLC>` field per claim. The value is the first of
64 numbers. Claims contain no issue or folder IDs and use the existing project metadata
scope. Distinct fields preserve both offline claims. The `number_blocks` cursor uses a
device-local `v2:<project ID>` key. Issues store `issueNumberClaimV2` with the project,
number, block field and issued project key. Bare lookups wait if their claim is missing.

The oldest eligible non-overlapping claim wins by HLC, with the field name breaking a tie.
The authority settles up to 64 replacements per receipt in fresh blocks and keeps the same
issue IDs. Each old issued spelling remains on the losing issue as an
`issueNumberAliasV2:<KEY-N>` field. The native `keys:resolveIssue` query accepts
`KEY-N~<issue ID>` with the current issue visibility checks. A bare old key keeps the
winning issue. The native, agent and GitHub readers use the shared resolver during an unsettled overlap.
H2 owns scheduling
with an authority that can read the affected Issues scopes and admission of the existing
project counter and new claim writes.

## 21 Nov 2026: native computed cells are rebuilt locally

Decided for KOB-424. Stored computed cells and errors remain visible through the
normal row indexes. Native writes them as local tracked projections. View selection
and transient leases are local, and `databaseComputedLeasesLocal` retains leases
across accepted row materialization. The sync host can replay dirty keys after receive,
repair or restart. Dirty generations are acknowledged in the same transaction as the
refresh. Computed filters and sorts wait while the relevant projections are pending.

## 21 Nov 2026: native protocol and baseline use the same values marker and pin

Decided for KOB-435 and KOB-510. V2 export, batch verification and row admission accept
`values_present` once per database-row mutation as a boolean set. This marker does not
affect routing. Onboarding checks the installed baseline's workspace and full import origin
against signed controls before it activates capture and binds sign-in.

## 21 Nov 2026: device pairing stays on the desktop loopback listener (KOB-478)

The desktop binds to `127.0.0.1` and accepts only its own loopback Host header
(`krnl-api/src/lib.rs`, `bind` and `local_only`). Its `/api/pair` route serves callers on the
same machine. Hosted pairing serves its public origin. Keeping the desktop listener local
preserves the trust boundary of the app's other routes. Remote device pairing needs a transport
that expressly exposes pairing without exposing the rest of the desktop API.

## 21 Nov 2026: desktop health checks the local store (m-routes-leftovers)

TypeScript checks Postgres and the core checks the local store. Both report the database status,
timing on success and the commit if known. A cron-authorized `?deep=1` also checks hosted
configuration on TypeScript. On the core that check returns an empty configuration list because
the hosted services are absent. (A hosted core now lists its problems: see 11 Dec 2026.) Builds with test identities still report `people: true` for the
side-by-side runner (`krnl/tools/side-by-side/run.mjs:316`).

## 21 Nov 2026: shared GitHub writes run at the workspace authority

Decided for KOB-187. A native shared workspace keys GitHub installations by workspace and
upstream installation ID, repositories and strays by project and upstream repository ID, and
imported issues by project, upstream repository ID and issue number. R1 commits each bounded
import page and its request receipt together. Its resource key is the JSON tuple
`["github/2", workspace, namespace, project, upstreamId]`, with null for absent components.
A command for an existing connection also names the row incarnation, so a delayed unlink
cannot disconnect its replacement.

Preflight retains the oldest installation, repository and stray IDs. It preserves suspension
and dismissal flags and reparents release feeds with their IDs and queue entries intact.
Feeds for one product are reconciled in the same transaction. The GitHub indexes are non-unique because standalone profiles retain their existing semantics and
shared duplicates can already exist on disk.

Only the device holding the connecting person's token may poll. The authority host verifies
that provenance and applies the digest in its signed workspace. Local poll delivery receipts
carry the workspace ID. Shared pull and push release capture uses the R6 producer. H2 wires
the verified callers to these handlers. Shared calls through a legacy mutation entry point
return `unavailable`.

## 21 Nov 2026: native OS proof supports the 64-bit release targets (m-os-proof-32bit)

The desktop releases support 64-bit Linux and macOS. The native clock conversion
(`krnl-api/src/native_auth.rs`, `continuous_time`) uses the clock types on those targets.
Some 32-bit Linux ABIs would need an explicit widening conversion. Revisit that with the
first 32-bit release target. Hosted sign-in uses the service session and has no native clock.

## 21 Nov 2026: native database relation edges are local projections

Decided for KOB-423 and KOB-509. Native edges have a unique
`(sourceId, propertyId, targetId)` tuple. The upgrade collapses duplicate tuples and
removes legacy edge operations. New projections reconstruct the index from merged
relation cells with tracked, local writes. The accepted relation edit retains its paired
cell operations. A missing target's typed ID can still identify rows that need repair
when the target arrives.

Verified kept rows promote with their archive origin and the fixed baseline clock.
The local index replaces their retained edge set. Standalone databases with older kept
rows can still use the original move-in path.

## 21 Nov 2026: verified native imports record archive and row origins

Decided for KOB-398, KOB-399, KOB-435, KOB-509 and KOB-510. A native import records the
SHA-256 of the exact compressed export bytes and importer plan 1 in
`sync_import_archives_v2`. The per-row inventory records which import created each
preserved ID in `sync_import_rows_v2`, even while a row is kept. Reused people keep
their existing provenance. The same transaction validates the archive inventory and
preserves the original kept content when unavailable attachments are rewritten. Raw document
payloads await the final inventory in an encrypted staging table that is dropped before
commit.

The legacy log retains its tagged clock namespace for standalone import. The v2 seed
and promotion use the full verified origin and the fixed foundation baseline clock.
Older imports without this record require a verified reseed before they can assert an
import origin.

## 21 Nov 2026: native v2 profiles recover app receipts before announcing accepted heads

Decided for KOB-445, KOB-447, KOB-450 and KOB-462. A source publishes its signed workspace
pin in the encrypted sync setting `workspace/2` after activating the signed baseline. Replica onboarding
supplies the equivalent pin. Normal v2 networking requires the signed policy and complete baseline.
A replica with a signed binding and a missing user row can receive catch-up. It serves shared data
and accepts shared writes after the user row and local sign-in are active. A pinned v2 profile
uses the v2 protocol. The app host owns baseline disclosure and serves snapshots only when the
admitted audience can read every included row.

A pull services control first, then keys, exact proofs and scoped data. The encrypted per-peer
`pull-page/2` checkpoint retains the current route and schedules another inventory pass after
progress. A send commits the captured transaction cursor and all signed envelopes in one
sync-database transaction. Its shared row mutation carries each field's final committed operation.
Intervening writes stay in the local audit journal. Receive retains the authenticated envelope
and an `apply-intent/2` setting before the app-store transaction that commits the receipt and dirty
rows. The profile repairs against current signed cuts and fork evidence before publishing accepted
heads and tracked scopes. Restart uses the app receipt to publish the head or retract an interrupted
apply that became ineligible. App projections and retry of lost publication use the store's durable
dirty generations. Compaction remains disabled.

## 21 Nov 2026: the shared native editor saves drafts in the encrypted profile

Decided for KOB-390 and KOB-452. Pending steps, the exact base and draft content, and an
in-flight request ID are stored by signed-in user, document and editing session in the
native profile. A browser copy covers writes that have yet to reach the core. An independent
session can recover a saved draft after a reload or loopback port change. It retires the
previous copy only after the new one is durable and the old copy still matches.
An older browser-only draft can be moved from its original origin into the profile.

The editor maps verified remote steps through the mounted transaction so selection and
undo history follow them. A snapshot with a different token and pending edits creates
a recoverable conflict. A definite application refusal retires its request and allows a
corrected draft on the verified base. A lost reply keeps its original request ID.
Loopback saves run regardless of Internet connectivity, and a memory-only draft can
always be downloaded while it is pending.

## 21 Nov 2026: native content move-in commits independently per page

Decided for KOB-442. A page's seed, projections and kept-row consumption share a savepoint.
A failed page retains its kept rows for repair and the batch progresses to the next page.
A source that promoted content before enrollment can carry its original snapshot in the
signed baseline. A replica accepts the existing ID only when its eligible import origin
matches the page and decoding that initial Yjs update reproduces the kept body and version.

## 21 Nov 2026: native document commits check exact bases and report missing dependencies

Decided for KOB-390 and KOB-452. The shared native read includes the exact update-set
token and the prepared editor commit checks it inside the write transaction. Existing
shared write and restore actions pass a profile-local numeric handle in `baseVersion`.
The handle is bound to the full digest in the encrypted profile. An unguarded append
uses an internal handle from its own read. A native editor read or submit with incomplete
Yjs history returns `waiting` so the client keeps its draft until the dependency arrives.
Standalone
document calls continue to use their numeric revision and version guards.

## 21 Nov 2026: native baseline activation verifies coverage and fences shared writes

Decided for KOB-435, KOB-509 and KOB-510. A source enumerates the pinned workspace's
live rows and known tombstones in the snapshot used to prepare its pages. Source
installation and activation check that the manifest established the whole inventory.
The scope policy still supplies field selection and verified import provenance.

A pending pin fences ordinary shared writes and receive on both devices. A source may
atomically replace its unactivated pin with a verified manifest from the same workspace.
It removes the abandoned source journal contributions while retaining the original
legacy rows. Replicas resume their authenticated pin.

V2 row operations have a structural `values_present` field for database rows. A boolean
records whether the `values` container exists, and cells keep their independent operation
IDs. Older v2 histories without the marker retain their existing empty-object fallback.
The core golden vector pins the new wire value and operation identity.

## 21 Nov 2026: native capture keeps row writes and dependency changes atomic

Decided for KOB-398 and KOB-447. A captured row write has a savepoint for the SQL row,
legacy log, invalidation and v2 outbox. An error caught by its caller rolls back that
mutation. Direct admitted seeds and local contributions carry retention provenance so
later receive and repair replay can see them. Changing an absent row from a wait to a
tombstone or conflict queues it and its known dependants in the batch receipt.

Projected fields preserve their underlying shared values in the local
`sync/004-projection-fields-v2` migration. Ordinary replacements compare shared images
for both logs. An inbound shared change drops stale projection values and queues repair.

## 21 Nov 2026: v2 pulls resume only from receiver-confirmed staging

Decided for KOB-462. The v2 open frame carries the receiver's exact partial history route or
proof identity, item hash, position and next offset. A sender can restart an uncommitted item
from zero after reclamation and still use its monotonic durable ACK cursor for committed items.
The pre-release open frame with a bare page request is superseded.

The encrypted transport stage index reserves one full logical item per peer and four in total.
A different transfer replaces the peer's prior reservation. A fifth peer reclaims the oldest
inactive reservation. The receiver enforces contiguous full-sized nonfinal fragments within a round.
Admission reserves space for the final frame. Pairing allows the same ten-minute confirmation
window and three thirty-second transport windows as the existing native pairing server.

## 21 Nov 2026: restart requires a verified process container to release a run

Decided in KOB-419. Both runners tag their process container in the saved launch record.
The native runner starts PTY sessions. The kit runner starts process groups. Either can
recover a systemd scope. An empty leading process group cannot establish that an
uncontained run is gone, so both runners preserve its hold for its owner.

## 21 Nov 2026: verified onboarding can resume enrollment and adopt an exact import

Decided for KOB-446 and KOB-510. The encrypted onboarding journal retains the verified signed
enrollment entries until the complete graph is durable. Restart can finish it without the
original join, pairing or recovery session. The baseline manifest must match the signed
workspace row, full import origin and manifest digest before pages are installed.

A verified local import may adopt signed imported rows whose full normalized local snapshot
matches. The onboarding transaction replaces the matching materialized copy through the
baseline reducer and installs signed rows that are absent locally, retaining legacy audit
history. Divergence refuses the page and preserves the local app rows.

## 21 Nov 2026: retired authorities transfer receipts before successor activation

Decided for KOB-385. The first authority may activate from its signed pin. Every later
authority imports the complete version-2 ledger snapshot of its durably retired predecessor
before accepting commands. The host authenticates the exact snapshot bytes from that predecessor
and binds them to the accepted authority transition. The encrypted transfer is for the named
successor only. The snapshot includes all committed receipts, retired epochs and finished resource
generations. The predecessor can reconstruct the snapshot after a restart.

A replay matches the workspace, request ID, authenticated claimant and intent digest. The digest
commits the original resource scope and action. The host authorizes that scope under current
rights even when the effect deleted the target. The active epoch is required for new execution.
A recovered start reply never grants another launch permit.

## 21 Nov 2026: an unverified terminal cleanup stays held

Decided in KOB-404. Stopping a macOS run can signal the leader's group while it still owns
the process ID. A terminal job can move into another group, so an uncontained run that
requires cleanup ends with a hold and a message asking its device owner to verify the
remaining processes before releasing it.

## 21 Nov 2026: the baseline source publishes the imported document seed

Decided for KOB-442. Move-in projects the final kept snapshot and all accepted deltas into
the page's blocks, Markdown, search and backlinks before consuming the kept rows. The
projection is a tracked local write. Content history and human attribution keep their
exported values.

In a shared import, the page must carry the pinned archive digest and importer plan.
The seed identity is SHA-256 over the `krnl-doc-import-seed-v1` domain with a zero byte,
then the JSON pair of the versioned import origin and page ID. Its first 128 bits form
the typed `docUpdates` ID payload. The next 53 bits used by Yjs come from the low bits of
digest bytes 16 through 23. The versioned `importSeed` marker also commits to the version
and canonical document JSON. Creation time comes from the imported page.

Only the verified baseline source writes the seed. Yjs can allocate item clocks and
encode rich content in different orders across processes, so replicas wait for that one
update before consuming their matching kept rows. They project the current merged editor
state. A missing or unprovable origin leaves the kept rows available for migration.

## 21 Nov 2026: ordinary detach and sweep retain shared attachment bytes

Decided for m-sweep-sync-claim. A document detach keeps shared storage metadata and bytes
when it removes the current attachment claim. Existing reference checks still keep claims
needed by other pages or revision history. An enrolled device excludes the pinned
workspace's storage from orphan sweep, including in the final delete transaction. Rows
whose workspace is ambiguous are retained on an enrolled device. The upload nonce cleanup,
standalone arrival grace and existing explicitly authorised purge use their existing rules.

## 21 Nov 2026: board JSON keeps the core's number and text limits (m-js-values)

Keep the current desktop behaviour for v0.1.0. Revisit an individual case when a supported
client or saved board depends on it.

The hosted board and agent code uses JavaScript numbers and UTF-16. The core's JSON parser
refuses a lone surrogate escape or a number outside the supported range
(`board_ops.rs`, `parse_board_json`). Board output already uses JavaScript-style number
rendering, including zero and rounding to a double (`Node::json`).
The core's 40-unit diagnostic truncation stops at a whole character (`agent_boards.rs`,
`shown`, and `js.rs`, `js_slice`). Resize undo spreads a string into Unicode characters
(`board_ops.rs`, `assign`), where the hosted spread uses UTF-16 units.
Field handling keeps the existing own-property checks and board ID rules. The base64 decoder
for a stored board image digest can accept partial padding that hosted `atob` refuses
(`agent_api/boards.rs`, `digest_hex`).

## 21 Nov 2026: relation settings compare by key and value (KOB-430)

Keep the core's sorted JSON maps. Reordering keys in a relation setting preserves its target,
direction and paired property. The core accepts the reorder and emits no schema change for it
(`database_relations.rs`, `prepare_relations`, and `krnl-store/src/track.rs`).
The hosted write checks compare JSON text, so a reorder can be refused as a relation target change
or counted as a schema change (`hub/convex/lib/databaseRelations.ts:115` and
`hub/server/engine/runtime.ts:285`). Changing an actual relation setting still requires removing
and recreating the relation.

## 21 Nov 2026: unusual database view requests keep the desktop evaluator's limits (KOB-409)

Keep the following differences for requests and stored rows the hub client does not produce.
The stored-data cases would widen the desktop query or require a fuller PostgreSQL cast implementation.

- Node's base64url decoder can stop at characters the core skips (`cursor_keys` and
  `base64_lenient`). A hand-written view cursor can therefore decode on the core alone.
- A valid cursor sent with `rowIds` passes the core's cursor checks and the IDs select the
  rows. The hosted query refuses its unused cursor parameters. The client sends a null
  cursor with changed row IDs.
- For a nested view with sorts, PostgreSQL can join a first ancestor from another database.
  The core reads only this database's rows and falls back to the child's sort values
  (`database_view` and `view`).
- PostgreSQL accepts text array literals as cursor paths and some float spellings, such as
  hexadecimal floats, inside paths. The core accepts JSON arrays and its decimal and
  special float syntax (`key_param` and `float8`).
- PostgreSQL can compute calendar days outside the core's timezone and epoch range. The
  core answers “timestamp out of range” for those values (`micros_of_seconds` and `zone_day`).

The hosted reference is `hub/server/engine/databaseQuery.ts` in `compileDatabaseView`.

## 21 Nov 2026: shared document intents carry causal checkpoint heads

Decided for KOB-465 and KOB-466. Native metadata and placement intents use a `v1` JSON
format, typed row IDs, a transaction ID and a baseline checkpoint digest with sorted causal
heads. Intent IDs hash the versioned JSON with distinct SHA-256 domains. Replay follows
known parents and uses the intent ID to order concurrent records. An unknown dependency
waits. The writer supplies heads from the admitted document or placement scope.

Metadata stores explicit clear and set separately. Concurrent distinct values stay in the
local conflict projection. The page shows the last common value, or its checkpoint value
when no unambiguous common edit exists. A resolution identifies the fields it resolves and
must follow their conflicting heads. Placement commits parent and folder as one pair. A
cycle, depth overflow or scope change leaves the previous pair in place. Admission, local
persistence and the resolve API are owned by the writer and sync host packages.

## 21 Nov 2026: the shared native editor uses exact update-set bases

Decided for KOB-390 and KOB-452. The native editor reads and submits through
`prosemirror:nativeRead` and `prosemirror:nativeSubmit` in the activated baseline's workspace.
A base token is `v1:` and the hex SHA-256 of the domain, length-prefixed page ID and sorted
32-byte update fingerprints. A fingerprint hashes the JSON tuple of the row's identity,
update, step count, optional step payload and client ID. Existing rows use their storage ID.
New shared step groups carry a random 128-bit update identity and a format-1 `syncStep`
with the predecessor, result and optional native request ID. The fingerprint includes the
predecessor and request ID.

Continuations walk backwards from the live update set and verify each predecessor by
removing exactly one group. Forks, unknown predecessors and paths outside retained history
return the merged snapshot. Native submissions compare the token in the write transaction.
A retry with the original 128-bit request ID and payload returns its accepted base token
while its update remains admitted. Standalone editor calls keep their numeric contract.

## 21 Nov 2026: issue export Markdown includes kept activity

Native issue Markdown uses the same merged activity scan as the native table export.
Kept activity shares the live ordering and count limit, and a live copy takes precedence.
The hosted exporter reads the same activity from its live index.

## 21 Nov 2026: exports check kept document and database parents

A legacy native export can read a kept parent after checking its workspace stamp and the
same project and folder access used for a live parent. A live copy takes precedence.
An unresolved kept page stays out of the export. The hosted backend reads live parents.

## 21 Nov 2026: imported keys and incomplete work stay inert

`krnl-import` keeps API key rows aside because an export leaves out the token hash and hint.
A key made on the hosted app cannot authenticate against the core from this data.

An unfinished run stays kept because its claim, resume and execution state cannot be
recreated. Ended runs import as history. A scheduled function supplied by a legacy file stays
kept because workspace exports exclude scheduler state and the function may already have run.
Keeping these records neither restores an authority nor schedules new work.

## 21 Nov 2026: a table port includes move-in for its kept rows

Every workspace table carried by the hosted export must have a native table at release
(`krnl/crates/krnl-import/src/tests.rs`, `carried_follows_the_cascade_maps_export_rules`).
A later release that adds a carried table also moves compatible rows kept by existing
installs through the native change log, with their original ids and creation times.

## 21 Nov 2026: hierarchy edits include kept database descendants

Before changing a row's parent, order or archive state, the core moves in its verified
descendants from the same database and workspace. They then use the existing depth, archive
and relation rules. A legacy row whose ownership cannot be verified stays kept. The hosted
backend already has these rows in its database tables.

## 21 Nov 2026: deletion follows kept row ownership and file claims

The hosted backend walks live rows. The core also checks kept sub-items and their incoming edges
during a purge, within the original workspace and database. Move-in checks the same ownership
before it promotes a row or claim. A file still claimed in a surviving workspace keeps its bytes
and moves its storage accounting to that workspace, following the live-file deletion rule.

## 21 Nov 2026: scoped key wraps bind readers and policy epochs

Decided for KOB-445 and KOB-450. V2 uses one canonical JSON signed HPKE record per recipient.
Signatures and associated data carry v2 purpose labels. The wrap binds the workspace, place,
feature, epoch, key ID, epoch's founding policy, issuer and recipient. New readers can get the
history for their current grant. Forwarding and opening both check the current live reader.

A membership loss that could have exposed the current epoch blocks new use until a signed
policy advances it. The founding authority derives a stable key from its device key, the
signed policy and full scope, so concurrent retries agree. A successor may rewrap retained
history. It advances the epoch to publish a new key under its own device root. Competing
retained key IDs block key selection until the epoch advances.

## 21 Nov 2026: v2 batches authenticate the frontier before decryption

Decided for KOB-435, KOB-445, KOB-449 and KOB-450. V2 batches use canonical JSON headers and
row-mutation payloads. The signature and batch hash cover a v2 domain prefix and postcard
length-delimited header and ciphertext. The exact header is AES-GCM associated data. A fresh
random salt in it changes the derived per-batch key on every seal.

Verification checks the signed author's edit grant and device clock at the named frontier
and the active cut proofs and rotation gate from current replay. The key ID binds the full
scope. Decryption accepts only typed v2 fields, origin-compatible baselines and portable
data. The authority can supply a newly bound user's initial row for onboarding. Row admission
checks the signed user binding and independently resolves placement before app apply.

## 21 Nov 2026: batch run links can arrive before their runs

KOB-387 keeps a `runIssues` link until the core sees a terminal run status or the run's
tombstone. The Issues scope can deliver the link before the Workspace scope delivers the run.
The hosted backend removes a link when its run is missing (`hub/convex/lib/agentHooks.ts:203`).
When the core's claim check reaches its cleanup budget, an indexed lookup checks for a confirmed
run in the same transaction. A retained link alone cannot hold the claim, and older unresolved
links cannot hide a run that would block it. The core can grant the claim on that check when the
hosted walk would wait for another cleanup batch.

## 21 Nov 2026: an MCP connection is reviewed in the app, not the browser

Decided by the orchestrator after the Mac walk and review of KOB-187.

An MCP client (Claude Code, Codex) sends the person to `/api/mcp/authorize`, which redirects to
`/connect/mcp`, in their default browser. On `main` the browser is where they are signed in. On the
desktop it is not: the launch token is handed only to the app's own windows (`token_script` in
`krnl-desktop/src/main.rs`), and a browser must never get it, so the page there was a dead end. Inside the
window, sending the person on to the client's address was refused too, as the window never leaves the core's
origin.

The desktop core serves these routes in `krnl/crates/krnl-api/src/mcp_handoff.rs`.

- `POST /api/native/mcp-handoff` accepts the current page's OAuth query as JSON, capped at 32 KiB.
  The core reads up to four start bodies at once, each with a five-second deadline. It checks the
  live client registration and exact redirect before taking the single review slot and opening
  `/connect/mcp#review-mcp=<review-id>` in the app. A waiting review expires after ten minutes on
  either clock. If the window cannot open, the core releases the slot and returns `unavailable`.
- `GET /api/native/mcp-handoff` requires the launch token and returns the waiting review ID and query.
  The desktop matches the review ID to the page it opened. The polling credential goes only to the
  browser that started the hand-off.
- `POST /api/native/mcp-handoff/<review-id>/done` requires the launch token. The person can discard
  the review, freeing the slot immediately. Approval and cancellation check the live registration
  and exact redirect before preparing a callback. Approval runs the existing consent mutation with
  the parked OAuth parameters and the person's workspace and access choices. Consent rolls back if
  review expires in the transaction. Cancellation writes no grant. An invalid registration ends the
  hand-off and clears the slot without a callback.
- `GET /api/native/mcp-handoff/poll` takes the browser's credential in `X-KRNL-MCP-Poll`. Approval or
  cancellation frees the review slot immediately. The browser can collect the same answer until the
  code expires or, for cancellation, for two minutes. The core keeps up to sixteen such answers and
  checks the live registration and exact redirect again on each delivery. After three consecutive
  failed polls, the browser page says KRNL OS is not answering and offers **Start again**.
- `GET /api/native/mcp-handoff/<review-id>/done` requires the launch token. The desktop shows
  **Approved** after consent and **Connected** once the client exchanges the code successfully.

All routes require the configured host. Starting also requires an exact match to the configured
`Origin`. The other routes reject foreign origins and browser fetch metadata, and polling needs a
custom header that cross-origin pages cannot send
without CORS permission. Responses are served with `no-store`. The hosted consent flow still sends
the signed-in browser directly to the OAuth client. In the desktop app, a consent link pasted
directly into the window tells the person to start from their MCP client and use the browser hand-off.

## 21 Nov 2026: revocation cuts prove the retained branch backward

Decided for KOB-447 and KOB-462. A signed cut names the exact retained head. Proof progress
walks from it toward sequence one, requiring the expected hash and sequence at each step.
Proofs are indexed by stream and a BLAKE3 hash of the little-endian sequence followed by the
32-byte head. Retained proofs remain available when membership replay voids a cut.

An uncut stream freezes at the first competing sequence. Incomplete proofs keep the cut
blocked. If both membership and scope controls pin a stream, their common verified prefix
bounds replay. The repair transaction publishes the replacement accepted head after it has
rebuilt the affected app rows and dependencies.

## 21 Nov 2026: native sync history has indexed, durable pages

Decided for KOB-447 and KOB-462. The encrypted sync database keeps v2 signed history under
its own tables. Route keys distinguish controls, per-recipient keys, batch streams and blobs.
Retained payloads use bounded parts. A continuation is a monotonic route position and byte
offset, with offset zero marking a complete item. Competing batch hashes at one stream
sequence are retained separately. An accepted head advances by exact predecessor after the
app-store receipt. Local outbox inserts and the outbound journal cursor commit together.

All item classes share a round budget of 8 MiB and 512 items, with frames up to 256 KiB.
Encrypted staging charges fragment bytes plus fixed overhead in the same transaction, capped
at 64 MiB per peer and 256 MiB per core. The round gate allows one active round per peer and
four per core. Proof progress and verified hashes survive restart apart from the app receipt.

## 21 Nov 2026: v2 routes rows by admitted placement

Decided for KOB-445, m-sync-relations and the form and product credential items. The native
v2 matrix routes descendants through typed parents and uses the closest signed restricted
folder, otherwise the project or workspace. It resolves both images against the pinned workspace,
authorized scope policy and admitted history. Unknown required parents wait. A cross-audience
move uses a fresh creation and a separate deletion. An optional target can use a placeholder
when its audience is independently established.

V2 streams encode `krnl/sync/2:` followed by compact JSON of the typed scope. Membership,
grants and folder audiences come from signed controls. The data stream filters local
projections, ephemeral state, sign-in, form tokens and product credentials. Storage metadata
uses the separately authorized attachment manifest path. Legacy sync keeps its v1 table map.

## 21 Nov 2026: Purging a page preserves existing file access

Decided in KOB-431 and KOB-501 for both backends. A surviving page in the same workspace can
keep a file it already shows in its body, pending edits or revisions. The sole claim moves as a
detached claim and keeps the original page's project and folder access. A reference in another
workspace needs its own existing claim to keep the file. Workspace purge moves the storage
accounting to that claim's workspace so later batches can finish.

## 21 Nov 2026: pairing requires a verified local sign-in selection

Decided for KOB-391 after review. The existing device reads its local binding before approving
pairing. A binding marked `legacy_unverified` requires local reselection before the device
writes any enrolment entries or names an app user in the welcome. Standalone sign-in can
continue using the local binding. An unbound device may pair without naming an app user.

## 21 Nov 2026: End on a native run terminal cancels the run

Decided in KOB-418. Ending a live run from its native terminal enters the same stop path as
cancelling the run. Without a systemd scope, krnld on Linux also stops jobs in the terminal's
other process groups using process handles opened while the session ID is pinned. The Node
runner has no native terminal End command. If ownership cannot be verified, a held run stays
held.

## 21 Nov 2026: Yjs compares table widths by array position

Decided in KOB-454. The upstream `y-prosemirror` writer compares arrays as objects and skips null
values. The core's writer (`krnl/crates/krnl-docs/src/yjs.rs`) compares array lengths and positions so
a change from `[120]` to `[120, null]` reaches Yjs. It still skips null fields in attribute objects.

## 21 Nov 2026: v2 sync reduces fields within one row creation

Decided for KOB-398, KOB-435, KOB-449 and KOB-509. The v2 store records admitted data by
operation ID. It compares write kind, numeric HLC and canonical operation bytes, in that order.
Whole `databaseRows.values` writes stay in the legacy reader. The v2 reducer uses typed cells
and keeps an explicit null distinct from a clear. A delete wins within its creation origin.

An edit without its creation waits. An edit to a different known incarnation is refused.
Two admitted creations with the same typed row ID quarantine the row, remove it from the app
tables and keep both candidate histories in the encrypted journal. Attaching a v2 origin to an
existing legacy row requires the verified baseline path. Materialization preserves local fields
outside the accepted operation set. These rules apply to the v2 path.

## 21 Nov 2026: v2 sync journal migration retains the native change log

Decided for KOB-435 and KOB-449. The encrypted app store gains an independent v2 journal,
indexed by operation ID and typed row, and a registry of row creation origins. Named migrations
make builds that predate these tables refuse the file.

The legacy journal view gives each original record a byte key from the JSON tuple
`[1,hlc,table,row,field,rawValueHex]`, with SQL NULL represented separately from the original value bytes.
Legacy U+0000 field exclusions are carried across by this key. A legacy row's earliest creation
clock is retained as an audit hint. V2 creation origins must come from the verified baseline.
The migration leaves materialized cells and original operations available to the native reader.

## 21 Nov 2026: local sign-in adoption follows the last assignment

Decided for KOB-391. Native adoption replays the original user log in clock order. A token
must still be on the unique live user row selected by the last surviving local assignment.
A later clear, reassignment or deletion prevents fallback to an earlier assignment. Adoption
also requires a recorded creation clock to distinguish import from ensure. Corrected bindings
carry `adoption: "replayed"` in the encrypted device-local binding.

The old adoption migration wrote a whole-millisecond creation time and used either
`via: "ensure"` or `via: "import"`. Existing unmarked bindings with that shape keep their
person and carry `adoption: "legacy_unverified"`. Shared-write activation must ask for a local
selection for those bindings. A fractional creation time or a sync binding supplies evidence
of a separate binding write. Standalone sign-in uses the same existing row.

## 21 Nov 2026: native sync v2 addresses and operation identity

Decided for KOB-445, KOB-449 and KOB-510. Native v2 reserves `krnl/sync/2`, `krnl/join/2`
and `krnl/pair/2`. The scope address is the typed workspace row, place, feature and epoch.
An import origin carries all 32 bytes of the archive SHA-256 and the importer plan number.
The signed policy and the transport that enable v2 use these contracts when they land.

The operation ID is the compact UTF-8 JSON tuple of format, row creation origin, HLC as
`[millis,counter,device]`, table number, row ID, write kind and change. Object keys are sorted
recursively. The complete tuple avoids digest collisions and requires no new dependency.
Treat these bytes as operation data and keep them inside the encrypted journal and transport.
At equal clocks compare the bytes lexicographically. User writes outrank baselines, which
use the fixed zero clock. A set to JSON null, a clear and a row delete have distinct tags.
Transaction, batch and placement metadata do not change the ID. These formats are native-only.

## 21 Nov 2026: the per-caller call limit is counted in memory

Decided by the orchestrator (m-rpc-rate-limit).

The hosted app counts each caller's `/api/rpc` calls a minute in Postgres (`hub/server/rpcLimit.ts`),
so all its instances share one count, and forgets callers in its jobs sweep. A device is one
process: the core keeps the same count in memory (`rpc_limit.rs`), with the same limit, windows,
caller keys and refusal, and forgets callers not seen for an hour when the table grows. The count
starts again when the app does. A request with no sign-in that asks for anything but the agent
kit's live queries is refused unrun, as before, and is not counted.

## 21 Nov 2026: removing a folder also moves rows an import kept aside

The hosted app moves the folder's live contents to its parent (`hub/convex/folders.ts:262`).
The core also moves any rows of the workspace still in `importedRows`, in batches, so they
reach their live tables with the same folder assignment. Removing a top-level folder clears
the kept rows' folder id.

## 21 Nov 2026: board JSON past 512 levels is refused unread

Decided by the orchestrator (register issue: a deeply nested board could stop the app).

On `main` a board's snapshot and each change are read with `JSON.parse`, which has no nesting limit,
and the checks after it refuse anything nested past 200 levels with "Board nesting is too deep"
(`hub/convex/lib/boardOps.ts`, `safeIds`). The core read the same text with serde_json's nesting limit
turned off, and its reader takes a stack frame for every level: text nested deeply enough runs the
thread out of stack (serde_json's own documentation of `disable_recursion_limit` warns of it), which
stops the whole app, not the one call.

New board text is refused without deserializing it when it exceeds 201 container levels.
From 202 through 512 levels the core and hosted say "Board nesting is too deep". Above
512, the core keeps the original invalid-JSON refusal for new input. The iterative
desktop snapshot reader can now read older snapshots beyond both limits without
growing the stack. A checkpoint of a legacy snapshot may keep or reduce its depth.
The existing board and replay size limits still apply.

## 21 Nov 2026: an open work queue job comes back as it was

The decision “imported open work queue snapshots stay inert” above superseded this earlier policy.

Decided by the orchestrator.

krnl-import moves an issue whose work queue job is still open (queued, working, in review) in without
its `workQueue` field and keeps the field aside (`krnl/crates/krnl-import/src/lib.rs`, `QUEUE_JOBS`),
from before the core had the work queue. Nothing put it back, so a job that was waiting when the
workspace was exported never returned. `workQueue:moveIn`
(`krnl/crates/krnl-api/src/functions/work_queue_move_in.rs`), run at start and every five minutes with
the other move-ins, patches the kept job back onto its issue through the change log.

The job comes back in the state it was exported in. A job left `working` stays `working`: nothing in
the work queue starts or retries a job by itself on either backend (`hub/convex/workQueue.ts` has no
sweep), so it cannot run twice because it moved in. Its worker carries on, or a person uses Recover, as
on `main` after the worker went away. A kept job is dropped instead when its issue has had a job set
here since, or was deleted for good. One whose issue this device never had, or that is stamped with
another workspace, stays kept. `main` has no move-in: an export there is never read back in.

## 21 Nov 2026: a what's true? link's origin is checked at every send

Decided by the orchestrator after the security review of the KOB-187 ports.

On `main` the origin someone types is checked against the approved list when the link is made
(`hub/convex/whatsTrue.ts:354`, `serviceOrigin`), and every later command goes to whatever origin the
link row holds (`hub/convex/lib/whatsTrue.ts:181-192`). There the row can only have been written by that
check. In the core a link row can also arrive from another device, so `remote` in
`krnl/crates/krnl-api/src/functions/whats_true/lib.rs` checks the origin against this device's list
again before it sends anything, the token included. what changed?'s `remote` already does this on `main`
(`hub/convex/lib/whatChanged.ts:152-174`).

The difference shows only for a link whose origin is no longer on the list (taken out of
`WHATS_TRUE_ORIGINS` after linking, or never on this device's list): `main` would still call it, and the
core answers `origin_not_approved` "Use an approved what's true? HTTPS origin. This address is not on the
list this KRNL OS allows."

## 21 Nov 2026: hosted sign-in stays on the hosted server

The KOB-187 port plan (`PORT-PLAN-20261120.md` §1g) keeps hosted sign-in on the server. TypeScript
handles the WorkOS-backed `/api/auth/*` session endpoints and the `/api/auth/sso/*` endpoints for
what changed? and what's true?
(`hub/server/session.ts:315-319`, `hub/server/sso.ts:645-651`, `hub/server/handler.ts:274-306`).
The core router omits both groups (`krnl/crates/krnl-api/src/lib.rs:500-523`). The desktop establishes
a local identity at launch and installs its native reauthentication verifier
(`krnl/crates/krnl-desktop/src/main.rs:274-288`).

## 21 Nov 2026: desktop health reports local liveness

This earlier decision was superseded by “desktop health checks the local store” above.

TypeScript checks Postgres reachability and reports the deployed commit and database timing on
success. A cron-authorized `?deep=1` also checks hosted configuration
(`hub/server/handler.ts:220-241,438`). The local `GET /api/health` returns `{ok: true, people: …}` for
any query string (`krnl/crates/krnl-api/src/lib.rs:511`). It is a liveness check for the loopback
server and reports whether the running build serves test identities. The desktop opens its local
store before it starts the server (`krnl/crates/krnl-desktop/src/main.rs:260-288`).

## 21 Nov 2026: desktop GitHub needs Device Flow and polling

This records the state before Device Flow. See the GitHub decisions above for current desktop
sign-in and webhook behaviour. Polling is still pending.

Under KOB-187 decision D1, TypeScript and the core read six `GITHUB_*` settings from the
environment (`hub/convex/lib/github.ts:18-29`, `krnl/crates/krnl-api/src/functions/github_lib.rs:53-69`,
`krnl/crates/krnl-api/src/outbound.rs:107-110`). The desktop starts the core without setting them
(`krnl/crates/krnl-desktop/src/main.rs:274-288`). With those settings unset, connecting, listing
available repositories, linking and importing use “GitHub is not set up here yet.” The project
status reports `configured: false`, setup redirects to `/`, and the webhook returns 503 “GitHub is
not set up” (`krnl/crates/krnl-api/src/functions/github_actions.rs:34-47`,
`krnl/crates/krnl-api/src/functions/github.rs:143`,
`krnl/crates/krnl-api/src/functions/github_http.rs:52-57,139-147,218-221`).
The desktop listener is bound to loopback, so GitHub cannot deliver webhooks to it
(`krnl/crates/krnl-desktop/src/main.rs:229-242`, `krnl/crates/krnl-api/src/lib.rs:536-540`).
Device Flow would supply a user sign-in and polling would bring changes to the desktop.

## 20 Nov 2026: the core has no key to seal what changed? tokens yet

Decided in the KOB-187 port plan (D5).

On `main`, a linked product's token is sealed with AES-256-GCM under `WHAT_CHANGED_ENCRYPTION_KEY`,
bound to its project (`hub/convex/lib/whatChanged.ts:133-151`). The core seals and opens the same way,
`iv.tag.body` in base64, but takes the key from one seam, `key` in
`krnl/crates/krnl-api/src/functions/what_changed/lib.rs`, which gives none today. So every seal and
open answers as `main` does with the key unset: `not_configured` "what changed? encryption is not
configured on this KRNL OS". A link by hand is refused that way after what changed? has accepted its
token, enable stops there before it takes the project's lease, and a command or capture through a link
saved elsewhere is refused the same way. The key is to be derived later from the workspace's sync
scope key, so that every member's device can open a link, and the seam is where that goes. The core's
tests give the seam a key through `WHAT_CHANGED_ENCRYPTION_KEY`, as `main`'s tests do.

A hosted core has the key since 16 Dec 2026 ("A hosted core seals what changed? links with the legacy key").
This entry still holds for a local core.

## 20 Nov 2026: outbound redirects use HTTPS only

Recorded in the KOB-187 GitHub port review.

On `main`, GitHub's REST and OAuth helpers use Node's `fetch`
(`hub/convex/lib/github.ts:148,180`), which can follow a redirect to an HTTP destination.
The core's shared client sends only HTTPS. The GitHub helpers follow redirects one hop at a
time and fail the outbound request if a redirect points to HTTP. When that failure reaches
the caller, an RPC action answers `Server Error`, the agent API returns HTTP 500
`server_error`, and the setup callback redirects with `github=failed`.

## 20 Nov 2026: file sweep grace starts when metadata arrives on this device

The hosted sweep (`hub/server/files.ts:234`) ages files by creation time and rechecks claims in its
shared database before deleting. On the desktop, file metadata and its claims can arrive in different
sync batches. Deleting the metadata writes a tombstone that removes it on every device.

The store records `_storage.local_arrival` on the first insert, including an insert by sync. Updates
leave it alone, and the change log carries only the document fields. The desktop sweep requires local
file chunks and a full day since that arrival, then checks live and kept claims again in the deletion
transaction. Existing rows whose local arrival is unknown remain ineligible. If move-in copies bytes
for a file that arrived by sync, each kept claim stays until a live row claims the same file.

## 20 Nov 2026: write receipts go when the next one is kept

Decided by the KOB-187 port lane L5 (S4), under the brief's rule: the code stays unless an answer
differs.

On `main`, a write sent with an `opId` keeps its first answer as a receipt, and a resend gets that
answer. `cleanupWriteReceipts` (`hub/server/engine/runtime.ts:1114`) deletes receipts older than 24
hours, the 5,000 oldest on each five-minute run of `/api/jobs`. The core deletes every receipt older
than 24 hours each time it keeps one (`krnl/crates/krnl-api/src/rpc.rs:246`). Neither looks at a
receipt's age when it replays it. So they differ only in when a receipt over 24 hours old goes: on
`main` within five minutes (later when more than 5,000 are waiting), in the core at the next write
that keeps a receipt.

Only a resend more than 24 hours after its write could see that. The one client that sends `opId`s
(`hub/src/backend/client.ts:184-246`) tries a write at most four times, 0.3 to 1.2 seconds apart, each
try within 90 seconds. No periodic job was added. A computer asleep for a day between two tries is
the one case left: `main` would run that write again, and the core would give its first answer.

## 20 Nov 2026: the file sweep has no R2 notes to work on

Decided by the orchestrator in the KOB-187 lane brief (S4).

On `main`, `sweepFiles` (`hub/server/files.ts:234`) has four steps. Steps 2 and 3 remove the R2
objects named in `file_blobs`: a deletion's bytes, and an upload's whose metadata never committed.
The core keeps local file bytes in its own encrypted database (`fileChunks`), as `main` does for a
file whose `store` is `postgres`, and deletes them in the same write as their metadata
(`storage.rs` `delete`). It never writes a `file_blobs` note, so `files:sweep`
(`krnl/crates/krnl-api/src/functions/file_sweep.rs`) ports steps 1 and 4 only and counts 0 for the
other two.

## 20 Nov 2026: outbound answers have a default size limit

Recorded in the KOB-187 outbound client review (T0).

On `main`, calls such as `gh` (`hub/convex/lib/github.ts:147-167`) read the full answer at any
size with `res.text()` or `res.json()`. The Rust client's default cap is 32 MiB per response body
to bound memory use. A request can set its own cap with `Request::limit`. The client returns
`Failure::TooLarge` when the response body exceeds that request's cap.

## 20 Nov 2026: no count of RPC calls to purge

Recorded by the KOB-187 port lane L5 (S4).

On `main`, `takeRpcCalls` (`hub/server/rpcLimit.ts:17`) counts each caller's `/api/rpc` calls a minute
in the `rpc_calls` table, so every server instance shares one count, and `purgeRpcCalls` (`:43`, the
first thing `/api/jobs` runs, `hub/server/handler.ts:417`) forgets callers not seen for an hour. The
core has no `rpc_calls` table and counts no `/api/rpc` calls: it listens on 127.0.0.1 for the one
window holding its launch token. Its only count by caller, the client error reports'
(`krnl/crates/krnl-api/src/functions/client_errors/report.rs` `Reporting`), is kept in memory until
the app quits. There is nothing to purge, so `purgeRpcCalls` is not ported.

## 20 Nov 2026: half a surrogate pair in a sheet's tab name

Recorded by the KOB-187 port lane L5 (S2), for the orchestrator to confirm.

On `main`, a tab's name is read from Google's page with `JSON.parse` and its `&#…;` entities are
replaced (`hub/server/googleSheets.ts:145-170`), and JavaScript keeps half of a UTF-16 surrogate pair
as it is. A Rust string holds only whole characters. In the core
(`krnl/crates/krnl-api/src/functions/google_sheets.rs`), an entity that names half a pair becomes
U+FFFD, and a tab whose name escapes half a pair (`\ud800`) does not parse, so it is listed only if
one of the page's links names it, where `main` lists it either way. Google writes whole characters,
so only a page made to do this meets it.

## 20 Nov 2026: GitHub and release rows an earlier import kept aside move into their tables

Decided in the port plan of 20 Nov 2026 (T1), with D9 for the sync scopes.

The core now has `main`'s ten GitHub and release tables (`hub/convex/schema.ts:849-1043`). Before it
had them, krnl-import kept the installations, repositories, release feeds, pull request links and
changelog entries of an export aside in `importedRows`. An import now writes them straight into their
tables. The rows an earlier import kept are moved in by `github:moveIn`, a job `main` has no copy of,
which runs at start and every five minutes with the other periodic jobs
(`krnl/crates/krnl-api/src/functions/github_move_in.rs`). Each row keeps its id and creation time and
goes through the change log, so sync sends it as it sends an import. Until a row has moved, an export
reads it with the live rows and deleting for good takes it with its project, issue or workspace.

Which rows sync (D9): installations, repositories, release feeds, the records of the tries on their way
to what changed? (`releaseSends`) and the pull requests no connected repository sent go with the
workspace's structure; pull request links, changelog entries and proposals go with its issues. Handled
webhook deliveries and the changes waiting for what changed? stay on the device that handled the
delivery and sends them. The tries' records sync so that no device deletes a project for good while a
try another device began may still reach what changed? (decided by the orchestrator during R4).

On `main` a feed takes its changes with it in the same write (`hub/convex/lib/releaseFeeds.ts`
`dropFeed`). Here a feed turned off or disconnected on another device arrives by sync without the
changes this device holds for it. One still waiting is forgotten when its next try begins, as `main`
forgets a change whose feed went first (`hub/convex/releaseFeeds.ts` `begin` and `forward`). One that
had stopped would never be sent or shown again, so `releaseFeeds:sweep` also forgets the stopped
changes whose feed is gone, looking at up to 1,000 stopped changes a run, which `main`'s sweep has no
need to do (`forget_orphans` in `krnl/crates/krnl-api/src/functions/release_feeds.rs`). A device-local
cursor resumes the scan after a full page, survives restarts, and resets when the scan reaches the end.

## 20 Nov 2026: the core caps GitHub webhook bodies at 4.5 MB

Decided in the KOB-187 G5 review brief.

The TypeScript server reads the webhook body without an application limit (`hub/server/handler.ts:468`).
The hosted route goes through a Vercel Function (`hub/vercel.json:24`), whose ingress returns HTTP 413
`FUNCTION_PAYLOAD_TOO_LARGE` above its [4.5 MB limit](https://vercel.com/docs/functions/limitations#request-body-size).
When GitHub is configured, the core caps the raw webhook stream at 4,500,000 bytes before signature
verification and returns HTTP 413 with `FUNCTION_PAYLOAD_TOO_LARGE` as plain text above the cap.
This bounds unauthenticated buffering in the core and adds the hosted limit when running without Vercel.
With the webhook secret unset the core still returns 503 before reading the body. The setup route reads
only the URL query.

## 20 Nov 2026: an answer from GitHub in the wrong shape is a server error

Decided by the KOB-187 coordinator during G5.

Where `main` reads a field of what GitHub answered without checking it, an answer in the wrong shape makes
it throw: a TypeError reading a field of something that is not an object, or a validator refusing a value of
the wrong type in the step it is passed to. The caller gets "Server Error", or the setup page says the
connection failed (`hub/convex/http.ts:252-254`). The core checks each field where it reads it and answers an
internal error there instead (`shape` in `krnl/crates/krnl-api/src/functions/github_actions.rs`, `thrown` in
`krnl/crates/krnl-api/src/functions/github_http.rs`), which the caller sees the same way.

One place answers differently: the agent tool `github_repos`. On `main` it hands GitHub's list on with no
validator on its result (`hub/convex/github.ts:866-869`), so a repository GitHub listed with no `id` or
`full_name` comes back without `repo`, when it is the only one (sorting two such throws). The core refuses
the whole list with an internal error. GitHub's API always gives both, so only an answer that breaks
GitHub's own API can tell the two apart.

## 20 Nov 2026: MCP's address is the desktop's own loopback address

Decided in the KOB-187 port plan (D7).

On `main` the MCP sign-in's issuer and audience come from `ATLAS_PUBLIC_URL`, or `ATLAS_MCP_DEV_ORIGIN` for
a loopback address in development (`hub/server/mcpConfig.ts:2-13`), and with neither the MCP paths answer
503 "Remote MCP is not configured" (`hub/server/handler.ts:307-309`). The desktop has no such variables.
Instead it gives the core its own address, `http://127.0.0.1:<port>`, as the core's MCP address when it
starts (`App::set_mcp_origin`, called from `krnl/crates/krnl-desktop/src/main.rs`), read as
`ATLAS_MCP_DEV_ORIGIN` is read on `main`. The port is the one the database used last time, so the address
stays the same between launches. If that port is taken and the app moves to another, every MCP connection
made at the old address ends (its grant names the old resource) and has to be made again. A core never given
an address (`krnl-serve`) reads the two variables from its environment, as `main` does, so the side-by-side
check still gets 503 from an unconfigured core.

`POST /api/pair` uses the configured MCP origin for the `mcp` and `api` URLs. With missing or invalid MCP
configuration, it uses `http://127.0.0.1:<bound port>`. Both addresses come from the core under D7. On
`main`, pairing uses the request URL's parsed origin (`hub/convex/http.ts:198`).

## 20 Nov 2026: Enable releases is off in the core

Decided in the KOB-187 port plan (D4).

On `main`, Enable releases makes a what changed? product and its token for a project, and unlinking
revokes that token, through `hub/convex/lib/provision.ts`, when the deployment has
`WHAT_CHANGED_ORIGIN`, `WHAT_CHANGED_SECRET`, `WORKOS_API_KEY` and `ATLAS_PUBLIC_URL`. The desktop
cannot hold that shared secret or ask WorkOS, so the core answers as `main` does without them.
`whatChanged:status` has `provisioning: null`. `whatChanged:products` checks the person's rights, then
answers `not_configured` "Enable releases is not set up on this KRNL OS. Use Self-hosted what changed?
instead." `whatChanged:enable` checks the rights and its arguments, then the sealing key, which the core
does not have yet (next section), so it answers that key's `not_configured`; given a key, it takes the
project's lease, answers as products does and gives the lease back. Unlinking drops the link without
revoking its token and says so: `{ revoked: false, notice }` with `PROVISION_MESSAGES.notRevoked`. The
agent tools `release_products`, `release_enable` and `release_unlink` answer the same. A product is
linked by hand with a scoped token (Self-hosted what changed?, `whatChanged:link`).

The configured paths (`openSession` onwards, `spend`, the opened/settled records) are not in the core;
porting them is unit R5 of the plan, which waits for this decision to change.

## 20 Nov 2026: what's true? on the desktop holds no token and enables nothing

Decided in the KOB-187 port plan (D4 and D5).

On `main` a project links its docs to what's true? with a product token sealed under
`WHATS_TRUE_ENCRYPTION_KEY` (`hub/convex/lib/whatsTrue.ts:152-174`), and Enable docs makes the product and
its token through provisioning (`docsProvisioning`, :74-95), which needs WorkOS and a secret shared with
what's true?. The desktop has neither. The key sits behind a seam, `sealing_key(workspace)` in
`krnl/crates/krnl-api/src/functions/whats_true/lib.rs`, which has no key yet, and provisioning is always
off. So every call answers as `main` does with both unset:

- `whatsTrue:status` says `available: false` and `provisioning: null`.
- `whatsTrue:products` answers `not_configured` "Enable docs is not set up on this KRNL OS. Link a
  self-hosted what's true? with a token instead."
- `whatsTrue:enable` and `whatsTrue:link` answer `not_configured` "what's true? encryption is not configured
  on this KRNL OS" once their own checks pass, and `whatsTrue:overview` does for a linked project.
- `whatsTrue:unlink` works, but never revokes the token, as no session to what's true? opens: it answers
  `revoked: false` with the notice to revoke the token in what's true?.

The rate limit Enable docs spends (`whatsTrue:spend`) is not ported: only an open session reaches it. The
key is to come from the workspace's sync scope key, which every member device holds, so a link made on one
device opens on another.

## 20 Nov 2026: a what's true? link with no credential

Decided in the KOB-187 port plan (D6).

An export never carries a link's `credential` or `tokenId` (`hub/convex/lib/purge.ts:316-318`), so a link
an import brought has neither. On `main` every link has a credential (`hub/convex/schema.ts`
`whatsTrueLinks`). For a link without one the core answers:

- `whatsTrue:status` shows it, not provisioned.
- `whatsTrue:unlink` removes it without asking what's true? anything, which is what lets its project or
  workspace be deleted for good. On `main` the lease's `claim` would refuse it, as its returns validator
  wants a credential.
- `whatsTrue:overview` and the docs tools answer `not_configured` "what's true? encryption is not
  configured on this KRNL OS", where `main`'s `unseal(undefined, ...)` would throw.

## 20 Nov 2026: an imported attachment moves into storage without reserving any

Decided by the orchestrator in the port plan of 20 Nov 2026 (D10, step 4 of the u12 review's design for
KOB-181).

On `main`, every way bytes become a stored file first reserves room for them: the workspace's quota
(`hub/server/blobs.ts:248` `reserveQuota`) and the instance's ceiling (`:223` `reserveCeiling`), through
`reserveStorage` (`:266`). A file that does not fit is refused. The hosted app has no move-in. In the
native app, `files:moveIn` (`krnl/crates/krnl-api/src/functions/file_move_in.rs`) moves each attachment
krnl-import kept aside into file storage and reserves nothing. Its bytes are on this device already, and
they already count against the workspace's quota and the ceiling through `importedFiles`, so the move
takes them from one counted place to another. A workspace over its quota after an import still gets
every imported file moved in, and its next upload is refused, as on `main`.

On `main` a stored file's path is a random UUID (`hub/server/files.ts:116`). A moved-in file's path, and
its key, is `imported-` and its id instead, so every device that imports the same export moves it in
under the same path, and the row sync keeps names bytes each device has. Its row can reach a device by
sync before that device moves its own copy in; the kept bytes are then copied under the row's key and
the kept rows dropped, so the file counts once.

## 20 Nov 2026: a local profile with no email types DELETE LOCAL PROFILE

Decided by the orchestrator with the owner's standing delegation.

On `main`, `accountDeletion:schedule` asks for the account's email address and refuses an account that
has none (`hub/convex/accountDeletion.ts:98`). A native local profile has no email unless one was set,
so without this it could never be deleted. In the native app only, a profile with no email types the
words in `hub/src/pages/localProfileConfirm.txt` instead. They are trimmed as the email is, but not
case-folded. Anything else is refused with `bad_request` "Type DELETE LOCAL PROFILE exactly as it is
shown". A profile that has an email types its email, as on `main`.

The settings screen (`hub/src/pages/SettingsDeletion.tsx`) and the core
(`krnl/crates/krnl-api/src/functions/account_deletion.rs`) both read that one file, so the words shown
are the words checked. The workspace deletion dialog keeps `main`'s confirmation, the workspace name.

## 13 Nov 2026: native deletion asks for OS authentication, not a recent sign-in

Decided by the owner.

On `main`, `accountDeletion:schedule` and `workspaceDeletion:schedule` call `requireRecentSignIn`
(`hub/convex/lib/signIns.ts`), which needs a sign-in from the last 10 minutes. The native app has no
hosted sign-in to look at, so it asks the operating system instead: the window's "Use system
authentication" button calls `POST /api/native/reauthenticate`, which prompts with the platform's own
dialog and keeps an in-memory proof bound to the open profile for 10 minutes. Without that proof the
refusal is the same as `main`'s: `reauth` "Sign in again to confirm. Deleting needs a sign-in from the
last 10 minutes."

macOS uses LocalAuthentication. Linux support is recorded above. On Windows and a headless core
the route answers `unavailable` and both schedules refuse with `reauth`.

Deleting the local profile deletes only what is on this computer. The hosted account and its sign-in
stay, so a local core never makes the WorkOS call `accountDeletion:deleteLogin` makes (a hosted WorkOS core
may: 16 Dec 2026, "A hosted WorkOS core deletes a deleted account's WorkOS login, when told to").
