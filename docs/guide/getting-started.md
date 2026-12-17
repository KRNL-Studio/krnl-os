# Getting started

## Install

KRNL OS runs on macOS 11 or later (Apple silicon and Intel) and on Linux on x86-64. There is no
Windows app yet.

<!-- LAUNCH: confirm the 0.1.0 packages are published at KRNL-Studio/krnl-os-releases. -->
Download the package for your computer from the
[releases repository](https://github.com/KRNL-Studio/krnl-os-releases/releases). If its list is
still empty, the first public build is still to come.

- **macOS:** the `.dmg`. Open it and drag KRNL OS to Applications. It is signed and notarised, so
  macOS opens it without a warning.
- **Linux:** the `.deb` (Debian, Ubuntu and their relatives) or the AppImage (any other
  distribution).

To build it yourself instead, see [Build from source](../../README.md#build-from-source).

## Your first workspace

The first time KRNL OS opens, it asks you to **Name your workspace**. Type a name and choose
**Create workspace**. That is all: there is no account to make, and your workspace stays on your
computer. On its own, the app goes online only to check for updates. Everything else it sends goes
where you point it, such as a server you add; [What goes online](where-your-work-lives.md#what-goes-online)
lists it all.

The same screen can also **Import a workspace export**: a ZIP that **Settings → Export** made in
another copy of KRNL OS. To open a workspace that lives on a server instead, choose **Connect to a
server** and give it a name, its address and your invite or token. See [Where your work lives](where-your-work-lives.md).

Then make a project with **+ New project** under **Projects** in the sidebar. A project has a
name, a colour and an **Issue key** of up to five capital letters, such as `WEB`. Its issues are
numbered `WEB-1`, `WEB-2` and so on.

## Find your way around

The sidebar has:

- **Inbox**: what needs you, with a count of what is unread.
- **My issues**: every issue assigned to you, in every project.
- **Chat**: the workspace's `#general` channel and the others.
- **Knowledge**: documents and databases.
- **Agents**: the agents in the workspace, their runs and the questions they are waiting on.
- **Projects**: each project, with its own tabs: **Overview**, **Issues**, **Chat**,
  **Knowledge**, **Boards** and **Apps**.

At the top, **Search** (⌘K, or Ctrl+K on Linux) finds anything and runs any command. Press `?`
for the [keyboard shortcuts](keyboard-shortcuts.md). Your name at the bottom opens **Settings**,
**Connections**, the theme (System, Light or Dark) and the background texture.

## Where your data is

Your workspace is one encrypted database file, `krnl.db`:

- macOS: `~/Library/Application Support/studio.krnl.os/`
- Linux: `~/.local/share/studio.krnl.os/`

Its key is kept in the system keychain under **KRNL OS**. On Linux without a keychain service, the
key is kept beside the database as a credential tied to your computer and your account. Without
the key the database can't be read, so back up with **Settings → Export** (see
[Where your work lives](where-your-work-lives.md#export-and-backups)) rather than by copying the
file alone.

## Updates

KRNL OS looks for a new version when it starts and every 12 hours. It installs one only when the
package carries KRNL's release signature.

- On a Mac and with the AppImage, the app updates itself and asks whether to restart.
- With the `.deb`, it asks first, because installing it needs your computer's password.

Once a workspace has opened in a newer version, an older version refuses it with **This database
needs a newer version of KRNL OS**. Open it in the newer version instead.

## When the app does not start

The app shows what went wrong in a dialog, and writes it to `startup.log` in its log folder. To see
it in a terminal instead, start the app with `KRNL_NO_DIALOG=1` set.
