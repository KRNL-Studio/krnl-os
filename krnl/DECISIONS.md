# Rust core: where it answers differently from main

Every call the core serves answers as the TypeScript backend on `main` does: the same checks in the same
order, the same refusals and the same results. This file lists the few places where it does not, on
purpose, and who decided each one. A difference that is not listed here is a bug in the core.

## 20 Nov 2026: a Google Sheets answer is read to its end before its status is looked at

Recorded by the KOB-187 port lane L5 (S2), for the orchestrator to confirm.

On `main`, `request` (`hub/server/googleSheets.ts:83`) has `fetch` answer once Google's headers are in,
looks at the redirect and the status, and reads a body only from a 2xx answer, stopping at 20 MB. The
core's shared outbound client (`krnl/crates/krnl-api/src/outbound.rs`) hands over an answer only once it
has its whole body, read up to the same 20 MB. So a redirect or an error page from Google whose own body
passes 20 MB is refused as "This sheet is too big. Export at most 20 MB at a time.", where `main`
answers from its status. Google's redirects and error pages are a few kilobytes.

## 20 Nov 2026: half a surrogate pair in a sheet's tab name

Recorded by the KOB-187 port lane L5 (S2), for the orchestrator to confirm.

On `main`, a tab's name is read from Google's page with `JSON.parse` and its `&#…;` entities are
replaced (`hub/server/googleSheets.ts:145-170`), and JavaScript keeps half of a UTF-16 surrogate pair
as it is. A Rust string holds only whole characters. In the core
(`krnl/crates/krnl-api/src/functions/google_sheets.rs`), an entity that names half a pair becomes
U+FFFD, and a tab whose name escapes half a pair (`\ud800`) does not parse, so it is listed only if
one of the page's links names it, where `main` lists it either way. Google writes whole characters,
so only a page made to do this meets it.

## 20 Nov 2026: the file sweep has no R2 notes to work on

Decided by the orchestrator in the KOB-187 lane brief (S4).

On `main`, `sweepFiles` (`hub/server/files.ts:234`) has four steps. Steps 2 and 3 remove the R2
objects named in `file_blobs`: a deletion's bytes, and an upload's whose metadata never committed.
The core keeps every file's bytes in its own encrypted database (`fileChunks`), as `main` does for a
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

Only macOS has a prompt today (LocalAuthentication). On Linux, Windows and a headless core the route
answers `unavailable` and both schedules keep refusing with `reauth`, so neither a local profile nor a
workspace can be deleted there until the platform has a prompt.

Deleting the local profile deletes only what is on this computer. The hosted account and its sign-in
stay, so `accountDeletion:deleteLogin` and the WorkOS call it makes are left out of the core.
