# Restore a local home

Open **Settings → Your data → Local backups** in the desktop app on **This computer** or
**This Mac**. You can see when the last copy was made, whether it passed its checks,
how many copies you have and how much space they use. Choose **Back up now** before
a big change.

KRNL OS takes a copy every 24 hours while it runs. It catches up when you next open it or
within a few minutes of waking. It also takes a copy before upgrading an existing database.
If that copy fails, the upgrade stops. Before each copy the app checks for enough free
space for the database plus 64 MiB. If space is short, free some on the backup disk and
try again. The app only removes older copies after a new one passes its checks.

KRNL OS keeps the newest seven verified copies that fit in 2 GiB, including copies you
make yourself. Once you have two verified copies, it always keeps at least two, even if
they exceed 2 GiB. For example, if each copy takes 5 GiB, the app keeps two and needs
room for a third while it makes the next backup. Unreadable copies stay on disk and
count towards the size in Settings. They never displace a verified copy.

The app remembers which copies passed. It checks a copy again if its size or modification
time changes, or if the record is missing or damaged. Restore always checks the chosen
copy in full.

**These copies are on the same disk.** They can help after database damage or a bad
upgrade. They cannot help if the computer is lost or the disk fails. Keep a
[portable `.krnl` export](../vps.md#laptop-to-server) elsewhere. Follow steps 1 to 3
and save the separate move key in your password manager before closing the terminal.
You can also use **Settings → Your data** to save a workspace ZIP.

Each copy contains every workspace in this local home and the attachments stored in the
database. It leaves external files and objects where they are. Back those up separately.
Copies can still contain items you have deleted. They need the same computer, user account
and database key. Leave the keychain and any credential files beside the database intact.

## Choose a copy

1. Quit KRNL OS completely. On a Mac, press Command-Q. Stop any other core using the database.
2. List copies with the first command for your system below. Pick one from before the problem.
   The number in the name is the time in milliseconds since 1 January 1970 UTC. Larger numbers
   are later. Ignore temporary files.
3. Replace `home-1790000000000.db` in the restore command with that file's name.
   **This replaces the whole local home.** Later changes stay in the old database.
   Allow space for a copy of both databases. For a bad upgrade, use a fixed version of the
   app before reopening the restored home, or it will try the same upgrade again.

### macOS

In Terminal, for KRNL OS in Applications, run these commands one at a time.

```sh
ls -lt "$HOME/Library/Application Support/studio.krnl.os/backups/"
"/Applications/KRNL OS.app/Contents/MacOS/krnl-desktop" --restore-backup home-1790000000000.db
```

### Windows

In PowerShell, use the folder you installed KRNL OS in if it differs from the default.

```powershell
Get-ChildItem "$env:APPDATA\studio.krnl.os\backups" | Sort-Object Name -Descending
$app = "$env:LOCALAPPDATA\KRNL OS\krnl-desktop.exe"
$result = Start-Process -FilePath $app -ArgumentList '--restore-backup','home-1790000000000.db' -Wait -PassThru
$result.ExitCode
```

### Linux

In a terminal, for the Debian package, run these commands one at a time.
For an AppImage, replace `/usr/bin/krnl-desktop` with the path to your AppImage.

```sh
ls -lt "${XDG_DATA_HOME:-$HOME/.local/share}/studio.krnl.os/backups/"
/usr/bin/krnl-desktop --restore-backup home-1790000000000.db
```

## Check the result

The command checks the selected copy with your key and runs the database integrity check
before replacing anything. If verification fails, choose an earlier file. A running core,
a paused home or a pending move also prevents restore. Finish any move first.

On success the command exits with code 0. Open KRNL OS normally and check your work.
The old database and its journals stay together in a new `krnl.db.replaced-…` folder
beside `krnl.db`, outside the backups folder. If a restore is interrupted and the app reports
an unfinished replacement, keep that folder and the `krnl.db.importing` marker together
and seek help before changing any files.
