# More tools

## History

**History** holds your own Claude Code and Codex conversations, and your claude.ai and ChatGPT
exports, in one searchable place. Only you can see it. Open it with `g` then `h`, or from the command menu.

**Import** brings in a claude.ai or ChatGPT data export. It is read on your computer first, and
any keys, tokens or passwords are replaced with `[redacted]` before anything is sent. For Claude
Code and Codex, the **Claude Code** tab gives you a command to run on a connected computer, and
your chats then arrive as you work. Search shows matching sessions, the decisions and open work
found in them, and the passages themselves, and a map view shows how sessions relate.

## Connectors

Connectors bring data in from other services, on a schedule, into your databases. They run in a
helper beside the app and keep their keys in your system keychain, never in an agent's view. Set
them up in **Settings → Connectors** (owners, on this computer). They need Node.js 22.13 or newer.

| Connector | What it brings in |
|---|---|
| **GitHub billing** | Your GitHub spend |
| **Stripe** | Stripe's fees |
| **Burn alerts** | Warnings in a `#burn-alerts` channel when spending jumps or a renewal is near |
| **Webhooks**, **Gmail**, **Calendar** | Need a public address, so they run on a server, not in the desktop app |

The connectors are MIT licensed (`packages/connectors/`), so you can write your own.

## GitHub

A workspace owner or admin opens **GitHub** from a project's **Settings → Tools**. In the desktop
app there are two ways in, and both keep one credential in your system keychain:

- **Sign in to GitHub**: KRNL OS shows a code. Enter it at `github.com/login/device`, approve, then
  choose **Use this account**. You need a network connection for this.
- **Use a personal access token**: **Create a fine-grained token on GitHub** opens GitHub's form
  filled in with read-only access. Create it, paste it in and choose **Save token**.

Then connect repositories to the project, and import their open issues once if you like.

On a server, a pull request or commit that names an issue key (`WEB-12`) is linked to that issue,
merging a pull request that fixes an issue moves it to Done, and a published GitHub release becomes
an entry in the project's changelog. [GitHub in KRNL OS](../github.md) has the details, and what
the desktop app does not do yet.

## Dev mode

Dev mode puts a pencil on the apps a project builds. A team member points at an element on the
running app, says what is wrong, and it becomes an issue with the element, two screenshots and what
led up to it, so an agent can pick it up. Numbered pins on the page show what is already reported.

Set it up from the project's **Settings → Tools**: **Add a site** with its addresses, then add the
script it gives you to the app's pages. In the app, **Alt+Shift+K** (Option+Shift+K on a Mac)
opens dev mode, and then **Alt+Shift+P** starts a pin. [Dev mode](../devmode.md) has the details,
including testing as another user with the MIT-licensed dev mode SDK (`packages/devmode/`).
