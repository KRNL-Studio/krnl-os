# More tools

## History

**History** keeps your AI conversations together. It starts hidden in the sidebar.
Open it with **Find** or press `G` then `H`. On a phone, open **Projects → History**.

Choose **Import history** the first time, or **Import** later. Select **claude.ai** or
**ChatGPT** for a data export. KRNL OS reads it on your computer and replaces secrets
it recognises with `[redacted]` before sending it. For Claude Code and Codex, choose
**Claude Code** and run the command on a connected computer.

Search for a phrase to open the passage in its original conversation. Choose **Map**
to see how sessions relate.

## Connectors

Connectors bring data in from other services, on a schedule, into your databases. They run in a
helper beside the app and keep their keys in your system keychain, out of view of your AIs. Set
them up in **Settings → Devices → Connectors** (owners, on this computer). They need Node.js 22.13 or newer.

| Connector | What it brings in |
|---|---|
| **GitHub billing** | Your GitHub spend |
| **Stripe** | Stripe's fees |
| **Burn alerts** | Warnings in a `#burn-alerts` channel when spending jumps or a renewal is near |
| **Webhooks**, **Gmail**, **Calendar** | Need a public address, so they run on a server, not in the desktop app |

The connectors are MIT licensed (`packages/connectors/`), so you can write your own.

## GitHub

In the project, open **More → Settings → Tools**. An owner or admin can choose **Set up**
beside **GitHub**, or **Manage** if it is already connected.
The desktop app offers two ways to sign in. Both use your system keychain.

- Choose **Sign in to GitHub** to get a code. Enter it at `github.com/login/device`, approve, then
  choose **Use this account**. You need a network connection for this.
- Choose **Use a personal access token**, then **Create a fine-grained token on GitHub**.
  Create the token with read-only access, paste it in and choose **Save token**.

Then connect repositories to the project, and import their open issues once if you like.

On a server, KRNL OS links a pull request or commit to the issue it names, such as `WEB-12`.
Merging a pull request that fixes an issue moves it to **Done**. Publishing a GitHub release
adds it to the project's changelog. See [GitHub in KRNL OS](../github.md) for details.

## Dev mode

Report a problem in the app your project builds. A pin creates an issue with the element
you picked, screenshots and what led up to the problem. Numbered pins show existing reports.

In **More → Settings → Tools**, choose **Set up** beside **Dev mode**. Choose **Add a site**,
enter its addresses and add the script to the app's pages. In that app, **Alt+Shift+K** opens
dev mode and **Alt+Shift+P** starts a pin. Use Option instead of Alt on a Mac.
See [Dev mode](../devmode.md) for details, including testing as another user with the
MIT-licensed dev mode SDK (`packages/devmode/`).
