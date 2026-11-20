# Rust core: where it answers differently from main

Every call the core serves answers as the TypeScript backend on `main` does: the same checks in the same
order, the same refusals and the same results. This file lists the few places where it does not, on
purpose, and who decided each one. A difference that is not listed here is a bug in the core.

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
need to do (`forget_orphans` in `krnl/crates/krnl-api/src/functions/release_feeds.rs`).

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
