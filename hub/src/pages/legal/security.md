---
id: legal/security
title: Security
tier: legal
status: published
covers:
  paths: ["krnl/crates/krnl-api/src/functions/files_access.rs"]
  features: [security, auth, files]
  routes: [/security]
---
*Version 7.* 25 December 2026.

*What we can see, and how we protect your data.*

## What we can and can't see

KRNL OS stores your content, files and History without end-to-end encryption. That means:

- **We can technically read** your messages, issues, docs, boards, databases, files, dev mode pins and imported History, because they're stored on our servers in a form our servers can read.
- **You decide who opens your workspace.** Nobody at KRNL Studio opens it unless an owner or admin allows a visit. You choose the projects, whether we can only look or also change things, and for how many days. You can stop it at any time. Your workspace lists every visit and its reason.
- **Access to the machines is restricted.** Only our founder can reach production data, and only to keep KRNL OS running, fix a problem you report, keep it secure, or comply with the law. Your workspace also lists when someone connects to its machine. A very short connection can be missed.
- **We can't see** your AI provider credentials, your Claude Code or Codex sign-ins, or anything on your devices that you don't send to KRNL OS.
- **Credentials you give us** (for example a what changed? token) are stored encrypted, with a key kept apart from the database.

## How we protect it

- Everything between your browser or device and KRNL OS is encrypted with TLS, and browsers are told to use HTTPS only.
- Our database and file storage providers encrypt data at rest.
- For desktop sign-in, we store the public key of the device and a hash of its access grant. We encrypt the WorkOS refresh token so we can renew your session.
- Every request is checked against your workspace, project and folder access. Guests see only the projects they were invited to.
- A run someone else starts on your device reaches, in KRNL OS, only what both of you can reach. It still runs as your user on your machine, so let people edit there only if you would trust them with the machine. A chat run has only the KRNL OS tools, and none that reads your files.
- The agent kit on your devices updates itself only to versions signed by KRNL OS, and checks every file.
- We limit how often each IP address can request public pages, start sign-in or authorise a desktop app.
- For a running workspace, we save what changed about every 30 seconds, encrypted. We also make a full backup about every 6 hours while things are changing, sooner when a lot changes, and at least once a day, and keep the latest 24. In a quiet workspace those can reach back up to 24 days. When dashboard database backups are enabled, we take one every 15 minutes by default and keep the latest 96. Fly.io may retain encrypted backup copies for up to 90 days after deletion.

## Who handles your data

- **Fly.io:** runs each workspace and its database in Singapore (region `sin`).
- **Cloudflare:** carries traffic between you and KRNL Cloud, which it decrypts to pass on, stores workspace files and backups in R2, and checks for bots on forms that use Turnstile. It keeps copies of the app's own public files, not of workspace content. We ask for Asia-Pacific placement for new workspace buckets. This does not guarantee storage in Singapore.
- **WorkOS:** sign-in and sign-in emails (United States).
- **Resend:** sends account and billing emails when enabled, using your email address and details such as the workspace name.
- **Google and GitHub:** only if you sign in with them, or connect a GitHub repository.
- **what changed?:** our own release-notes service, only for projects you link to it.
- **Our merchant of record:** payments, tax and invoices.

The [Privacy Policy](/privacy) has the details.

## Reporting a problem

If you think you've found a security problem, email [team@krnl.studio](mailto:team@krnl.studio) with "Security" in the subject. Please give us a reasonable time to fix it before telling anyone else, and don't access other people's data while testing.
