---
id: legal/security
title: Security
tier: legal
status: draft
covers:
  paths: ["hub/convex/auth.config.ts", "hub/convex/filesAccess.ts", "hub/vercel.json", "krnl/crates/krnl-api/src/functions/files_access.rs"]
  features: [security, auth, files]
  routes: [/security]
---
*What we can see, and how we protect your data.*

## What we can and can't see

KRNL OS stores your content, files and History without end-to-end encryption. That means:

- **We can technically read** your messages, issues, docs, boards, databases, files, dev mode pins and imported History, because they're stored on our servers in a form our servers can read.
- **Access is restricted.** Only Rohit can reach production data, and only to keep KRNL OS running, fix a problem you report, keep it secure, or comply with the law.
- **We can't see** your AI provider credentials, your Claude Code or Codex sign-ins, or anything on your devices that you don't send to KRNL OS.
- **Credentials you give us** (for example a what changed? token) are stored encrypted, with a key kept apart from the database.

## How we protect it

- Everything between your browser or device and KRNL OS is encrypted with TLS, and browsers are told to use HTTPS only.
- Our database and file storage providers encrypt data at rest.
- Device keys and access tokens are stored only as hashes. A key is shown once, when it's made.
- Every request is checked against your workspace, project and folder access. Guests see only the projects they were invited to.
- A run someone else starts on your device reaches, in KRNL OS, only what both of you can reach. It still runs as your user on your machine, so let people edit there only if you would trust them with the machine. A chat run has only the KRNL OS tools, and none that reads your files.
- The agent kit on your devices updates itself only to versions signed by KRNL OS, and checks every file.
- Sign-in and other public endpoints are rate-limited.
- Nightly backups of the database are kept for 30 days, and a restore is tested every month.

## Who handles your data

- **Fly.io:** hosting, the app's server and the database in Singapore (region `sin`).
- **Cloudflare:** file storage (R2) in Singapore (APAC), and the bot check on public forms that use it (Turnstile).
- **WorkOS:** sign-in and sign-in emails (United States).
- **Google and GitHub:** only if you sign in with them, or connect a GitHub repository.
- **what changed?:** our own release-notes service, only for projects you link to it.
- **Dodo Payments:** payments, tax and invoices, as our merchant of record.
- **Vercel and Supabase:** the older version of KRNL OS, until we finish moving to Fly.io (Mumbai, India).

The [Privacy Policy](/privacy) has the details.

## Reporting a problem

If you think you've found a security problem, email [team@krnl.studio](mailto:team@krnl.studio) with "Security" in the subject. We reply within 2 business days. Please give us a reasonable time to fix it before telling anyone else, and don't access other people's data while testing.
