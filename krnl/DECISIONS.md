# Rust core: where it answers differently from main

Every call the core serves answers as the TypeScript backend on `main` does: the same checks in the same
order, the same refusals and the same results. This file lists the few places where it does not, on
purpose, and who decided each one. A difference that is not listed here is a bug in the core.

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

`POST /api/pair` hands out the configured MCP address for the `mcp` and `api` URLs, whatever `Host` the
request names. On `main` it hands out the address the request reached (`hub/convex/http.ts:197`). A core
with no MCP address configured does the same, as `main` does.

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

Which rows sync (D9): installations, repositories, release feeds and the pull requests no connected
repository sent go with the workspace's structure; pull request links, changelog entries and proposals
go with its issues. Handled webhook deliveries, the changes waiting for what changed? and the tries on
their way there stay on the device that handled the delivery, so a project's "still sending" hold is
seen only on that device.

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
