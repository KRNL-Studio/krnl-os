# Rust core: where it answers differently from main

Every call the core serves answers as the TypeScript backend on `main` does: the same checks in the same
order, the same refusals and the same results. This file lists the few places where it does not, on
purpose, and who decided each one. A difference that is not listed here is a bug in the core.

## 21 Nov 2026: a native terminal is published after target exec succeeds

Decided in KOB-396. The kit receives the target's exec result directly for pipe runs
and through a helper in a systemd scope. Native runs use the helper inside their
terminal, including without a scope. The daemon publishes the terminal only after the
target's positive reply. If startup cannot be verified, the launch record preserves
the hold.

## 21 Nov 2026: restart requires a verified process container to release a run

Decided in KOB-419. Both runners tag their process container in the saved launch record.
The native runner starts PTY sessions. The kit runner starts process groups. Either can
recover a systemd scope. An empty leading process group cannot establish that an
uncontained run is gone, so both runners preserve its hold for its owner.

## 21 Nov 2026: an unverified terminal cleanup stays held

Decided in KOB-404. Stopping a macOS run can signal the leader's group while it still owns
the process ID. A terminal job can move into another group, so an uncontained run that
requires cleanup ends with a hold and a message asking its device owner to verify the
remaining processes before releasing it.

## 21 Nov 2026: End on a native run terminal cancels the run

Decided in KOB-418. Ending a live run from its native terminal enters the same stop path as
cancelling the run. Without a systemd scope, krnld on Linux also stops jobs in the terminal's
other process groups using process handles opened while the session ID is pinned. The Node
runner has no native terminal End command. If ownership cannot be verified, a held run stays
held.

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

## 21 Nov 2026: imported open work queue snapshots stay inert

A workspace export can be followed by hosted claims, recoveries and completions.
Without a source cutover, native import keeps queued, working and in-review job
fields under `issues.workQueue`. Native cannot claim or recover these snapshots.
A locally configured job uses the usual queue rules.

## 21 Nov 2026: native file references use both loopback hostnames

KOB-443 applies the native server's host check to file links in pages and revisions.
Both `localhost` and `127.0.0.1` are valid over HTTP on the app's bound port. The
hosted backend recognises only its configured origin. Both accept durable
`atlas://file/…` references.

## 21 Nov 2026: issue export Markdown includes kept activity

Native issue Markdown uses the same merged activity scan as the native table export.
Kept activity shares the live ordering and count limit, and a live copy takes precedence.
The hosted exporter reads the same activity from its live index.

## 21 Nov 2026: exports check kept document and database parents

A legacy native export can read a kept parent after checking its workspace stamp and the
same project and folder access used for a live parent. A live copy takes precedence.
An unresolved kept page stays out of the export. The hosted backend reads live parents.

## 21 Nov 2026: a table port includes move-in for its kept rows

Every workspace table carried by the hosted export must have a native table at release
(`krnl/crates/krnl-import/src/tests.rs`, `carried_follows_the_cascade_maps_export_rules`).
A later release that adds a carried table also moves compatible rows kept by existing
installs through the native change log, with their original ids and creation times.

## 21 Nov 2026: imported keys and incomplete work stay inert

`krnl-import` keeps API key rows aside because an export leaves out the token hash and hint.
A key made on the hosted app cannot authenticate against the core from this data.

An unfinished run stays kept because its claim, resume and execution state cannot be
recreated. Ended runs import as history. A scheduled function supplied by a legacy file stays
kept because workspace exports exclude scheduler state and the function may already have run.
Keeping these records neither restores an authority nor schedules new work.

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

## 21 Nov 2026: Purging a page preserves existing file access

Decided in KOB-431 and KOB-501 for both backends. A surviving page in the same workspace can
keep a file it already shows in its body, pending edits or revisions. The sole claim moves as a
detached claim and keeps the original page's project and folder access. A reference in another
workspace needs its own existing claim to keep the file. Workspace purge moves the storage
accounting to that claim's workspace so later batches can finish.

## 21 Nov 2026: Yjs compares table widths by array position

Decided in KOB-454. The upstream `y-prosemirror` writer compares arrays as objects and skips null
values. The core's writer (`krnl/crates/krnl-docs/src/yjs.rs`) compares array lengths and positions so
a change from `[120]` to `[120, null]` reaches Yjs. It still skips null fields in attribute objects.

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
the hosted services are absent. Builds with test identities still report `people: true` for the
side-by-side runner (`krnl/tools/side-by-side/run.mjs:316`).

## 21 Nov 2026: native OS proof supports the 64-bit release targets (m-os-proof-32bit)

The desktop releases support 64-bit Linux and macOS. The native clock conversion
(`krnl-api/src/native_auth.rs`, `continuous_time`) uses the clock types on those targets.
Some 32-bit Linux ABIs would need an explicit widening conversion. Revisit that with the
first 32-bit release target. Hosted sign-in uses the service session and has no native clock.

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

## 21 Nov 2026: hosted sign-in stays on the hosted server

The KOB-187 port plan (`PORT-PLAN-20261120.md` §1g) keeps hosted sign-in on the server. TypeScript
handles the WorkOS-backed `/api/auth/*` session endpoints and the `/api/auth/sso/*` endpoints for
what changed? and what's true?
(`hub/server/session.ts:315-319`, `hub/server/sso.ts:645-651`, `hub/server/handler.ts:274-306`).
The core router omits both groups (`krnl/crates/krnl-api/src/lib.rs:500-523`). The desktop establishes
a local identity at launch and installs its native reauthentication verifier
(`krnl/crates/krnl-desktop/src/main.rs:274-288`).

## 21 Nov 2026: the core runs scheduled jobs in process

TypeScript's cron-protected `/api/jobs` runs housekeeping, due jobs, the release feed sweep and the
digests (`hub/server/handler.ts:415-436`). The core starts its scheduler when the local server starts
(`krnl/crates/krnl-api/src/lib.rs:543-550`). The scheduler runs due jobs and its own five-minute pass
for upload cleanup, the file sweep, job cleanup, the release feed sweep, digests and move-in
(`krnl/crates/krnl-api/src/scheduler.rs:154-165,425-453`,
`krnl/crates/krnl-api/src/functions/mod.rs:311-320`). This keeps local jobs running from the desktop
process without a hosted cron request. The hosted pass also purges RPC rate-limit rows and write
receipts.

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

## 21 Nov 2026: Google Sheets redirects return from their headers

On `main`, Google Sheets checks the status from the headers and reads up to 20 MB only for a
successful response (`hub/server/googleSheets.ts:83-110`). In the core a redirect returns from its
headers with an empty body (`krnl/crates/krnl-api/src/outbound.rs:524-535`). Sheets also selects
success-only body buffering with the 20 MB cap
(`krnl/crates/krnl-api/src/functions/google_sheets.rs:234-255`,
`krnl/crates/krnl-api/src/outbound.rs:537-545`). Both can act on the status and redirect location
without waiting for the response body.

## 21 Nov 2026: legacy sync changes with U+0000 keys

Decided in the KOB-187 review. The hosted store rejects U+0000 in object keys. On native upgrade
and sync replay, drop each legacy object entry whose key contains U+0000, at any depth, and apply
the rest of the value at the original change's clock. A change whose field name contains U+0000
cannot address a field and is excluded from the merge. Warnings identify the table, row and
field. The original log and signed batches retain their original values. Tombstones always
delete their row, regardless of any value they carry.

## 20 Nov 2026: outbound redirects use HTTPS only

Recorded in the KOB-187 GitHub port review.

On `main`, GitHub's REST and OAuth helpers use Node's `fetch`
(`hub/convex/lib/github.ts:148,180`), which can follow a redirect to an HTTP destination.
The core's shared client sends only HTTPS. The GitHub helpers follow redirects one hop at a
time and fail the outbound request if a redirect points to HTTP. When that failure reaches
the caller, an RPC action answers `Server Error`, the agent API returns HTTP 500
`server_error`, and the setup callback redirects with `github=failed`.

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

## 20 Nov 2026: file sweep grace starts when metadata arrives on this device

The hosted sweep (`hub/server/files.ts:234`) ages files by creation time and rechecks claims in its
shared database before deleting. On the desktop, file metadata and its claims can arrive in different
sync batches. Deleting the metadata writes a tombstone that removes it on every device.

The store records `_storage.local_arrival` on the first insert, including an insert by sync. Updates
leave it alone, and the change log carries only the document fields. The desktop sweep requires local
file chunks and a full day since that arrival, then checks live and kept claims again in the deletion
transaction. Existing rows whose local arrival is unknown remain ineligible. If move-in copies bytes
for a file that arrived by sync, each kept claim stays until a live row claims the same file.

## 20 Nov 2026: outbound answers have a default size limit

Recorded in the KOB-187 outbound client review (T0).

On `main`, calls such as `gh` (`hub/convex/lib/github.ts:147-167`) read the full answer at any
size with `res.text()` or `res.json()`. The Rust client's default cap is 32 MiB per response body
to bound memory use. A request can set its own cap with `Request::limit`. The client returns
`Failure::TooLarge` when the response body exceeds that request's cap.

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

## 20 Nov 2026: the file sweep has no R2 notes to work on

Decided by the orchestrator in the KOB-187 lane brief (S4).

On `main`, `sweepFiles` (`hub/server/files.ts:234`) has four steps. Steps 2 and 3 remove the R2
objects named in `file_blobs`: a deletion's bytes, and an upload's whose metadata never committed.
The core keeps local file bytes in its own encrypted database (`fileChunks`), as `main` does for a
file whose `store` is `postgres`, and deletes them in the same write as their metadata
(`storage.rs` `delete`). It never writes a `file_blobs` note, so `files:sweep`
(`krnl/crates/krnl-api/src/functions/file_sweep.rs`) ports steps 1 and 4 only and counts 0 for the
other two.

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

## 20 Nov 2026: no count of RPC calls to purge

Recorded by the KOB-187 port lane L5 (S4).

On `main`, `takeRpcCalls` (`hub/server/rpcLimit.ts:17`) counts each caller's `/api/rpc` calls a minute
in the `rpc_calls` table, so every server instance shares one count, and `purgeRpcCalls` (`:43`, the
first thing `/api/jobs` runs, `hub/server/handler.ts:417`) forgets callers not seen for an hour. The
core has no `rpc_calls` table and counts no `/api/rpc` calls: it listens on 127.0.0.1 for the one
window holding its launch token. Its only count by caller, the client error reports'
(`krnl/crates/krnl-api/src/functions/client_errors/report.rs` `Reporting`), is kept in memory until
the app quits. There is nothing to purge, so `purgeRpcCalls` is not ported.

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

Decided by the orchestrator with Rohit's standing delegation.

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

Decided by Rohit.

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
stay, so `accountDeletion:deleteLogin` and the WorkOS call it makes are left out of the core.
