# Rust core: where it answers differently from main

Every call the core serves answers as the TypeScript backend on `main` does: the same checks in the same
order, the same refusals and the same results. This file lists the few places where it does not, on
purpose, and who decided each one. A difference that is not listed here is a bug in the core.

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
