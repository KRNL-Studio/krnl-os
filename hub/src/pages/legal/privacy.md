---
id: legal/privacy
title: Privacy Policy
tier: legal
status: published
covers:
  paths: ["krnl/crates/krnl-api/src/functions/database_export.rs", "krnl/crates/krnl-api/src/functions/delete_forever.rs", "krnl/crates/krnl-store/src/schema/**"]
  features: [privacy, auth, data, files]
  routes: [/privacy]
---
*Version 9.* 25 December 2026.

KRNL OS is run by KRNL Studio ("we"). We are the data controller for your account data. This policy covers KRNL Cloud at krnlcloud.app, the dashboard at app.krnlcloud.app and each workspace at its own address under krnlcloud.app. It explains what we collect, why, who else handles it and what you can do about it. If anything here is unclear, write to [team@krnl.studio](mailto:team@krnl.studio).

## What we collect

- **Your account:** your name, email address and profile picture, from the email sign-in or from Google or GitHub if you sign in with them.
- **Billing:** your plan, seats and payment status. When you start a free trial or continue to checkout, we record which versions of the Terms and Privacy Policy you agreed to and when. Dodo Payments takes the payment and holds your card or bank details. We never see your full card number.
- **What you put in KRNL OS:** messages, issues, docs, canvases, databases, files, comments, and anything your agents write. We call this your content. It belongs to you.
- **Your devices and agents:** when you connect a device, we keep its name, its operating system, the agent kit version, which agents run on it, and the prompts and short results of runs started through KRNL OS.
- **History, only if you import it:** the Claude Code and Codex conversations you choose to import. History is private to you: no one else in any workspace can see it. Before upload, the kit removes text that looks like a password or key. That removal is best-effort, so don't rely on it alone.
- **Dev mode pins,** if your team uses dev mode on its own site: the note, screenshots of the page with form fields blanked, the page address, and recent errors and requests on that page.
- **Technical data:** IP addresses, used to limit abuse (for example too many sign-in attempts), and request logs, kept by our hosting provider for a short time to find and fix errors.
- **Cookies:** the dashboard uses `__Host-krnl_cloud_flow` during sign-in and `__Host-krnl_cloud_session` to keep you signed in. Each workspace uses its own `__Host-krnl_session` cookie. The public site at krnlcloud.app uses no session cookies. Your browser also keeps app preferences on your device. **We use no analytics, advertising or tracking cookies.**

## What we use it for

- To run KRNL OS for you and the people you work with: storing your content, showing it to the people and agents you give access to, and starting the agent runs you ask for.
- To keep KRNL OS safe: rate limits, preventing abuse, and investigating security problems.
- To run your subscription: trials, renewals, seats, and failed payments.
- To answer your emails.
- To tell you about changes to KRNL OS or these terms.

We don't sell your data, use it for advertising, or use your content to train AI models.

## Your AI agents

Agents you connect run on your own machines, through your own Claude Code or Codex account. When an agent reads your content, it sends that content to your AI provider (for example Anthropic or OpenAI) under your agreement with them, not ours. KRNL OS never sees your provider credentials.

You can also connect an AI app, such as Claude or ChatGPT, to your account. It can read and change what you allow, in the workspaces you allow. What it reads goes to the company that makes it, under your agreement with them.

On KRNL Cloud, an app's requests pass through our control service on their way to your workspace. That service does not keep what the app sends or is told. It keeps the app's name, the workspaces it has used, your settings for it, and when it was connected, last used and disconnected. It also keeps how many things were unread and waiting for you when a workspace went to sleep, so your Inbox can show them. You can switch an app off in any workspace, or disconnect it, in **Your AIs**.

## Who else handles your data

We use these providers to run KRNL OS. Each handles data only to provide its service to us.

- **Fly.io:** runs each workspace and its database in Singapore (region `sin`).
- **Cloudflare:** carries traffic between you and KRNL Cloud, which it decrypts to pass on, stores workspace files and backups in R2, and checks for bots on forms that use Turnstile. It keeps copies of the app's own public files, not of workspace content. We ask for Asia-Pacific placement for new workspace buckets. This does not guarantee storage in Singapore.
- **WorkOS:** sign-in, including sending sign-in codes by email (United States).
- **Resend:** sends account and billing emails when enabled, using your email address and details such as the workspace name.
- **Dodo Payments:** our merchant of record. It takes payments, works out tax, and sends invoices and receipts. It is the seller of record for your purchase, so it also holds the payment data it needs under its own [privacy policy](https://dodopayments.com/legal/privacy-policy).
- **Google and GitHub:** only if you sign in with them, or connect a GitHub repository. Importing a public Google Sheet reads it from Google; nothing of yours is sent.
- **what changed?:** our own release-notes service at changes.krnl.studio, also run by KRNL Studio, only for projects you link to it.

Cloudflare chose the location of older workspace buckets automatically. Some of these providers process data in other countries, including the United States. We'll list any new provider on this page before we use it.

Your workspace's owners and admins can see the content of that workspace, and members can see what their access allows. Anything you publish (a public form or a public changelog) is visible to anyone with its link.

## Who at KRNL Studio can see it

KRNL OS stores your content without end-to-end encryption, so we can technically read it. Nobody at KRNL Studio opens your workspace unless an owner or admin allows a visit. Only our founder can reach production data, and only to keep the service running, fix a problem you report, keep it secure, or comply with the law. The [Security](/security) page says exactly what we can and can't see.

## How long we keep it

- Your content stays until you delete it, or until the workspace is deleted.
- When the owner confirms deletion on the dashboard, the workspace closes immediately and deletion cannot be undone. We then remove the workspace, its files and its backups in R2.
- If you request account deletion in a workspace, you have 7 days to cancel the request. After that, the workspace deletes your account and History there. This does not delete your KRNL Cloud dashboard sign-in. In workspaces shared with others, what you wrote stays, shown as written by "Deleted user".
- When a free trial ends without a plan, or access ends for billing reasons, we take a final backup and stop the workspace. The owner has 30 days from the time the workspace stops to recover it or request an export. The dashboard shows the scheduled deletion date. If access has not been restored, we start deletion once the 30 days have passed and billing checks are complete. The owner can request an encrypted `.krnl` archive through **Export or delete** on the dashboard or ask [support@krnl.studio](mailto:support@krnl.studio) for help.
- After workspace deletion we keep the workspace identifier, its address and billing and invoice references. If you had a free trial, we also keep your email address, so that each person has one trial. We keep billing records for as long as tax law requires.
- For a running workspace, we save what changed about every 30 seconds, encrypted. We also make a full backup about every 6 hours while things are changing, sooner when a lot changes, and at least once a day, and keep the latest 24. In a quiet workspace those can reach back up to 24 days. When dashboard database backups are enabled, we take one every 15 minutes by default and keep the latest 96. Fly.io may retain encrypted backup copies for up to 90 days after deletion.
- Request logs are kept by our hosting provider for a short period, normally days.

## Teams

If your company pays for a Team plan, it decides what goes in its workspace, and we process that content for it. The [Data Processing Addendum](/dpa) covers this.

## Your rights

You can ask to see, correct, export or delete your personal data, and to withdraw consent. In a workspace, you can use Settings to change your name, leave or request account deletion. For help deleting your dashboard sign-in, email [team@krnl.studio](mailto:team@krnl.studio). To request an export or raise a privacy concern, email our grievance officer at [team@krnl.studio](mailto:team@krnl.studio). If you're not satisfied, you can complain to the Data Protection Board of India.

## Children

KRNL OS is for people aged 18 or over. If you believe a child has signed up, tell us and we'll delete the account.

## Changes

We'll post any change here. For a significant change, we'll tell you in the app before it takes effect.

## Contact

Write to [team@krnl.studio](mailto:team@krnl.studio).
