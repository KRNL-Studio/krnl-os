---
id: legal/privacy
title: Privacy Policy
tier: legal
status: draft
covers:
  paths: ["hub/convex/databaseExport.ts", "hub/convex/deleteForever.ts", "hub/convex/schema.ts", "krnl/crates/krnl-api/src/functions/database_export.rs", "krnl/crates/krnl-api/src/functions/delete_forever.rs", "krnl/crates/krnl-store/src/schema/**"]
  features: [privacy, auth, data, files]
  routes: [/privacy]
---
*Last updated [confirm: the day it goes live]. Version 1.*

KRNL OS is run by KRNL Studio [confirm: legal name and postal address], India ("we"). This policy says what we collect when you use KRNL OS at os.krnl.studio, why, who else handles it, and what you can do about it. If anything here is unclear, write to [team@krnl.studio](mailto:team@krnl.studio).

## What we collect

- **Your account:** your name, email address and profile picture, from the email sign-in or from Google or GitHub if you sign in with them.
- **What you put in KRNL OS:** messages, issues, docs, boards, databases, files, comments, and anything your agents write. We call this your content. It belongs to you.
- **Your devices and agents:** when you connect a device, we keep its name, its operating system, the agent kit version, which agents run on it, and the prompts and short results of runs started through KRNL OS.
- **History, only if you import it:** the Claude Code and Codex conversations you choose to import. History is private to you: no one else in any workspace can see it. Before upload, the kit removes text that looks like a password or key. That removal is best-effort, so don't rely on it alone.
- **Dev mode pins,** if your team uses dev mode on its own site: the note, screenshots of the page with form fields blanked, the page address, and recent errors and requests on that page.
- **Technical data:** IP addresses, used to limit abuse (for example too many sign-in attempts), and request logs, kept by our hosting provider for a short time to find and fix errors.
- **Cookies:** three, all needed for sign-in: `krnl_session` (keeps you signed in), `krnl_signed_in` (tells the site to open the app) and `krnl_oauth` (a few minutes, while signing in with Google or GitHub). Your browser also keeps app preferences on your device. **We use no analytics, advertising or tracking cookies.**

## What we use it for

- To run KRNL OS for you and the people you work with: storing your content, showing it to the people and agents you give access to, and starting the agent runs you ask for.
- To keep KRNL OS safe: rate limits, preventing abuse, and investigating security problems.
- To tell you about changes to KRNL OS or these terms.

We don't sell your data, use it for advertising, or use your content to train AI models.

## Your AI agents

Agents you connect run on your own machines, through your own Claude Code or Codex account. When an agent reads your content, it sends that content to your AI provider (for example Anthropic or OpenAI) under your agreement with them, not ours. KRNL OS never sees your provider credentials.

## Who else handles your data

We use these providers to run KRNL OS. Each handles data only to provide its service to us.

- **Vercel:** hosts the app and runs its server, in Mumbai, India, with a worldwide network for delivery.
- **Supabase:** the database and live updates, in Mumbai, India.
- **Cloudflare:** file storage (R2) [confirm: the bucket's location], and the bot check on public forms that use it (Turnstile).
- **WorkOS:** sign-in, including sending sign-in codes by email (United States).
- **Google and GitHub:** only if you sign in with them, or connect a GitHub repository. Importing a public Google Sheet reads it from Google; nothing of yours is sent.
- **what changed?:** our own release-notes service at changes.krnl.studio, also run by KRNL Studio, only for projects you link to it.

Some of these providers store or process data outside India. We'll list any new provider on this page before we use it.

Your workspace's owners and admins can see the content of that workspace, and members can see what their access allows. Anything you publish (a public form or a public changelog) is visible to anyone with its link.

## Who at KRNL Studio can see it

KRNL OS stores your content without end-to-end encryption, so we can technically read it. Only [confirm: Rohit] can reach production data, and only to keep the service running, fix a problem you report, keep it secure, or comply with the law. The [Security](/security) page says exactly what we can and can't see.

## How long we keep it

- Your content stays until you delete it, or until the workspace is deleted.
- When an owner deletes a workspace, it stays read-only for 14 days, so any owner can change their mind. Then everything in it is deleted.
- When you delete your account, it is locked for 7 days, and signing in lets you keep it. Then your account, your History and your sign-in are deleted. In workspaces shared with others, what you wrote stays, shown as written by "Deleted user".
- Nightly backups of our database are kept for 30 days, then deleted.
- Request logs are kept by our hosting provider for a short period, normally days.

## Your rights

You can ask to see, correct, export or delete your personal data, and to withdraw consent. Most of this is in Settings: change your name, export your data, leave a workspace, or delete your account. For anything else, write to our grievance officer, [confirm: name], at [team@krnl.studio](mailto:team@krnl.studio). We'll answer within 30 days. If you're not satisfied, you can complain to the Data Protection Board of India.

## Children

KRNL OS is for people aged [confirm: 18] or over. If you believe a child has signed up, tell us and we'll delete the account.

## Changes

We'll post any change here and update the date. For a significant change, we'll tell you in the app before it takes effect.

## Contact

KRNL Studio, [confirm: postal address], India. [team@krnl.studio](mailto:team@krnl.studio).
