# Getting started

## Install

KRNL OS runs on macOS 11 or later (Apple silicon and Intel) and Linux on x86-64.

Download the package for your computer from the
[releases repository](https://github.com/KRNL-Studio/krnl-os-releases/releases).

- On **macOS**, open the `.dmg` and drag KRNL OS to Applications.
- On **Linux**, use the `.deb` for Debian or Ubuntu, or the AppImage for other distributions.

If no package is available, see [Build from source](../../README.md#build-from-source).

## Your first workspace

On this computer you can start without an account. KRNL OS remembers how far you got
if you close the window part way through.

1. **What should we call you?** Enter your name and choose how much art to show.
   Choose **Next**. If you already have a server, choose **Connect to a server** here instead.
2. **What are you working on?** Name your first project, pick a colour and choose **Next**.
   **I'll look around first** takes you straight to **Today** without making a project.
   To start from a ZIP made with **Export workspace**, choose **Import a workspace export**.
3. **Bring your AIs**. Pick an AI and follow its instructions. When it says **Here**, choose
   **Open KRNL OS**. You can also choose **Do this later** and connect it in [Your AIs](agents.md).

## Start on Today

**Today** is the first page of your new workspace. It suggests things to try, such as
making a project or telling your AIs how you like to work.

When questions arrive, **Today** shows up to three at a time. Choose **Answer** to reply
in the chat thread or **Tomorrow** to come back to it. Open **Inbox** for the full list.

Once work is under way, move along the day's timeline to see what changed. Open an issue,
doc or run from there. Choose **Back to now** to return to the present, or **The day before**
to look further back.

## Find your way around

On a computer, the narrow sidebar shows a picture for each place. Rest the pointer over
it to see the names. Open **All projects** for the whole list or choose **New project**
to [make another](workspaces-and-people.md).
**Settings** is at the bottom, under **Find**. Your picture below it opens the account menu.

On a phone, the bottom bar has **Today**, **Inbox**, **Projects**, **Chat** and **Find**.
Open **Projects** for **Issues**, **Docs**, **Your AIs**, **Canvases**, **History** and
**Settings**. You only see places you can use.

Choose **Find** or press ⌘K (Ctrl+K elsewhere) to look up an issue, search for a phrase,
open a project or run a command. Try typing `New issue`. Press `?` outside a text field
for [keyboard shortcuts](keyboard-shortcuts.md).

## Make it yours

Open **Make it yours** from the menu under your picture or from **Find**. Pick a theme, or choose **System**
to follow your device. Under **Art**, choose **Full** for print under every page, **Quiet**
for less of it or **Plain** for none. You can also change text size, spacing and movement.

In the **Rail** layout, turn on **Words beside the icons** to keep the names in view.
**History** and **Canvases** start hidden. Choose **Arrange the sidebar** to show them,
hide other places or move them up or down. These choices apply to this workspace on this device.

## Where your data is

Your local work stays on this computer. See [What goes online](where-your-work-lives.md#what-goes-online)
for update checks and services you connect.

The desktop app keeps your local workspaces in one encrypted file, `krnl.db`.

- macOS: `~/Library/Application Support/studio.krnl.os/`
- Linux: `~/.local/share/studio.krnl.os/`

Its key is kept in the system keychain under **KRNL OS**. On Linux without a keychain service, the
key is kept beside the database as a credential tied to your computer and your account. Without
the key the database can't be read, so back up with **Settings → Your data** (see
[Where your work lives](where-your-work-lives.md#export-and-backups)) rather than by copying the
file alone.

## Updates

KRNL OS looks for a new version when it starts, every hour, and after your computer wakes. It
installs one only when the package carries KRNL's release signature.

- On a Mac and with the AppImage, the app gets the new version ready by itself. **Update now** then
  shows at the foot of the sidebar. Press it to restart into the new version, or just quit and open
  KRNL OS when it suits you.
- With the `.deb` and on Windows, it asks before it installs.

To look at any time, open **Settings**, then **You**, and press **Check for updates**. The version
you have is there too. You can also use the menu under your name, Find, or on a Mac
**KRNL OS > Check for Updates…**.

Once a workspace has opened in a newer version, an older version refuses it with **This database
needs a newer version of KRNL OS**. Open it in the newer version instead.

## When the app does not start

The app shows what went wrong in a dialog, and writes it to `startup.log` in its log folder. To see
it in a terminal instead, start the app with `KRNL_NO_DIALOG=1` set.
