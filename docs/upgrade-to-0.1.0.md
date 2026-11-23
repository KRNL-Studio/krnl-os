# Upgrade to KRNL OS 0.1.0

1. Quit the earlier KRNL OS app.
2. Install 0.1.0 and open the same profile. KRNL OS updates the local database in place and records that the profile has opened in 0.1.0.
3. Open your workspace and check your existing pages, issues and attachments.

An older build refuses the upgraded database with **This database needs a newer version of KRNL OS**. If you see that message, quit the earlier app and open the profile in 0.1.0 or later.

## Bring a hosted workspace to another device

Each desktop profile stays on one device. Device sync and backup are planned for a later release.

1. Ask the operator of the hosted workspace to create a workspace import archive with the KRNL OS export tool. It produces a `.jsonl.gz` file. [Export tool](../krnl/README.md)
2. Copy the archive to the destination device. Quit KRNL OS there, then launch the desktop app with `--import /path/to/workspace.jsonl.gz --as you@example.com`. Use your email address from the workspace.
3. Open the imported workspace. The import creates a local workspace from the archive at the time of export.

## Take files and documents from a desktop profile

1. As a workspace admin, choose **Settings → Export workspace**. Copy the ZIP to the destination device and extract it.
2. In the destination workspace, open **Docs** and choose **Import document** to bring in a Markdown page. Add the attachments you need from the extracted files.

This copies individual documents and files. The whole-workspace importer reads the hosted archive format described above.
