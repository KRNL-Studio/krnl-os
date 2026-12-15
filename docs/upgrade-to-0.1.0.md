# Upgrade to KRNL OS 0.1.0

1. Quit the earlier KRNL OS app.
2. Install 0.1.0 and open the same profile. KRNL OS updates the local database in place and records that the profile has opened in 0.1.0.
3. Open your workspace and check your existing pages, issues and attachments.

An older build refuses the upgraded database with **This database needs a newer version of KRNL OS**. If you see that message, quit the earlier app and open the profile in 0.1.0 or later.

## Bring a hosted workspace to another device

Each desktop profile stays on one device. To use a workspace from several devices, or with other people, put it on a server you run ([KRNL OS on your own server](vps.md)).

1. Ask the operator of the hosted workspace to create a workspace import archive with the KRNL OS export tool. It produces a `.jsonl.gz` file. [Export tool](../krnl/README.md)
2. Copy the archive to the destination device. Quit KRNL OS there, then launch the desktop app with `--import /path/to/workspace.jsonl.gz --as you@example.com`. Use your email address from the workspace.
3. Open the imported workspace. The import creates a local workspace from the archive at the time of export.

## Copy a workspace with an export ZIP

1. As a workspace admin, choose **Settings → Export → Export workspace**. It makes a ZIP of every table,
   page, issue, channel and file, with no keys.
2. Copy the ZIP to the destination device. In KRNL OS there, choose **Settings → Export → Import a
   workspace export** (or **Import a workspace export** on the first-run screen) and pick the ZIP.

The import makes a new workspace with you as its owner. The other members come in as former members, and
keys, room codes, connections and other secrets stay out, so reconnect agents and GitHub afterwards. The
desktop app imports only into its own Local home: to import into a server you run, open that server in a
browser.

## Move every workspace to your own server

To move the whole Local home to a server you run, with its members, history and keys, use **Settings →
General → Move this home** in the desktop app. [KRNL OS on your own server](vps.md#8-move-your-laptops-workspaces-to-the-server)
explains it.
