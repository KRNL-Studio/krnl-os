# Where your work lives

Every workspace has one home, and only that home writes to it. KRNL OS calls these places homes:

- **This Mac** or **This computer**: the database inside the desktop app. Free, private and
  works offline. A workspace here is for one person, so invite codes and members are hidden.
- **Your own server**: the same core, `krnl-serve`, on a Linux server you control. Your team
  opens it from their desktop apps, and agents keep working while your laptop is shut.

The desktop app can hold several homes at once, but one is open at a time. The workspace menu at
the top of the sidebar lists the workspaces in every home, and switching to another home reloads
the app.

## Add your own server

First set the server up: [On your own server, in one command](../vps-setup.md) does it with
Docker and TLS. Your sign-in token is the `token` value in `KRNL_AUTH_TOKENS` in the server's
`/srv/krnl/krnl.env`.

Then, in the desktop app:

1. On first run, choose **Connect to a server**. Later, open the workspace menu and choose
   **Add a remote home**.
2. **Name**: anything, such as `Office server`. **Host type**, if the app shows it: VPS (self-hosted).
3. **Server URL**: the server's address, such as `https://krnl.example.com`, with no path. Only
   `https://` addresses are accepted, apart from addresses on your own computer.
4. **Invite or token**: your token, or the one the server's admin gave you.
5. **Test connection**, then **Add home**.

The token is kept in your system keychain and sent only to that server. **Manage homes** in the
same menu renames a home or removes it. Removing a home only forgets its address and token: the
server and its workspaces stay as they are.

## Move a workspace to a server and back

An admin can move the workspaces of one home to another, from **Settings → General → Move this
home**:

1. Choose **Move this workspace to…** and pick the server. You must already have added it as a
   home.
2. Every workspace in this home moves together. Changes pause while a copy is sent and checked.
   The server then takes changes, and this computer keeps a read-only copy marked as moved. If
   anything goes wrong before that point, this computer takes changes again and nothing is lost.
3. Choose **Open it there** to carry on.

On the server's home, **Bring it back to this Mac** (or **this computer**) moves the workspaces
back the same way. A move replaces what is at the other end. It never merges two copies.

To do the same from the command line, see
[KRNL OS on your own server](../vps.md#8-move-your-laptops-workspaces-to-the-server).

## Export and backups

**Settings → Export** has three things:

- **Export workspace** (admins): a ZIP of every table, page, issue, channel and file in the
  workspace. It holds no keys.
- **Export my data**: your profile, History, messages and comments.
- **Import a workspace export**: make a new workspace from such a ZIP, here or on another computer.
  You become its owner. Everyone else comes in as a former member, and keys, codes, connections and
  other secrets stay out. A server home does not take imports yet: import on this computer, then
  move it.

On this computer, an export is your backup for now. Automatic backup and sync between devices are
planned for a later release. A server can back itself up to any S3-compatible bucket: see
[Backups](../vps.md#9-backups-to-an-s3-compatible-bucket).

Each page in Knowledge can also be downloaded on its own as Markdown or JSON, and a database view
as CSV.
