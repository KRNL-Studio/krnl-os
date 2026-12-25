# Where your work lives

Every workspace has one home, and only that home writes to it. KRNL OS calls these places homes:

- **This Mac** or **This computer**: the database inside the desktop app. Free, and it works
  offline. Its workspaces stay on your computer (see [What goes online](#what-goes-online)). A
  workspace here is for one person, so invite codes and members are hidden.
- **Your own server**: the same core, `krnl-serve`, on a Linux server you control. Your team
  opens it from their desktop apps. AIs on other devices can work while your laptop is shut.

The desktop app can hold several homes at once, but one is open at a time. The workspace menu at
the top of the sidebar starts with the open workspace and where it runs. **Switch to** lists the
workspaces in every home, each with where it is. A home that does not answer says so in its row.
Switching to another home reloads the app.

## Add your own server

First set the server up: [On your own server, in one command](../vps-setup.md) does it with
Docker and TLS. Your sign-in token is the `token` value in `KRNL_AUTH_TOKENS` in the server's
`/srv/krnl/krnl.env`.

Then, in the desktop app:

1. On first run, choose **Connect to a server**. Later, open the workspace menu and choose
   **Add…**, then **Add a remote home**.
2. If you see **Host type**, choose **VPS (self-hosted)**.
3. Enter the **Server URL**, such as `https://krnl.example.com`, with no path. Use `https://`
   except on your own computer. Choose **Continue**.
4. Fill in **Name (optional)** if you like. If asked for **Invite or token**, paste your invite
   link, code or token. Choose **Test connection**, then **Add home**. If the server uses
   browser sign-in, choose **Sign in with your browser** instead.

Where available, **Host type** also offers **KRNL Cloud**. Choosing it or pressing
**Set up KRNL Cloud** in **Settings → People** checks whether KRNL Cloud is open.
If it is, choose **Sign in to KRNL Cloud**.

The token is kept in your system keychain and sent only to that server. **Manage homes** in the
same menu renames a home or removes it. Removing a home only forgets its address and token: the
server and its workspaces stay as they are.

## Move a workspace to a server and back

An admin can move the workspaces of one home to another, from **Settings → Your data → Move this
home**:

1. Choose **Move this workspace to…** and pick the server. You must already have added it as a
   home.
2. Every workspace in this home moves together. Changes pause while a copy is sent and checked.
   The server then takes changes, and this computer keeps a read-only copy marked as moved. If
   anything goes wrong before that point, this computer takes changes again and nothing is lost.
3. Choose **Open it there** to carry on.

On the server's home, **Bring it back to this Mac** or **Bring it back to this computer**
moves the workspaces back the same way. A move replaces what is at the other end. It never merges two copies.

To do the same from the command line, see
[KRNL OS on your own server](../vps.md#8-move-your-laptops-workspaces-to-the-server).

## Export and backups

Open **Settings → Your data** for these options.

- **Export workspace** (admins): a ZIP of every table, page, issue, channel and file in the
  workspace. It holds no keys.
- **Export my data**: your profile, History, messages and comments.
- **Import a workspace export**: make a new workspace from such a ZIP, here or on another computer.
  You become its owner. Everyone else comes in as a former member, and keys, codes, connections and
  other secrets stay out. A server home does not take imports yet: import on this computer, then
  move it.

The desktop app keeps [seven encrypted local backups](local-backups.md) on the same disk.
They help after database damage or a bad upgrade. For a lost or broken computer, keep a
[portable `.krnl` export](../vps.md#laptop-to-server) elsewhere.
A server can back itself up to any S3-compatible bucket. See
[Backups](../vps.md#9-backups-to-an-s3-compatible-bucket).

Each page in Docs can also be downloaded on its own as Markdown or JSON, and a database view
as CSV.

## What goes online

The workspaces on this computer stay on it. Nothing in them is sent anywhere unless you move or
export them, connect an AI or a service to them, or open them from another home.

On its own, the desktop app makes one kind of request: **updates**. When it starts, every hour
after that, after your computer wakes, and when you ask it to, it asks the KRNL OS releases on
GitHub (`raw.githubusercontent.com`) whether there is a newer version. If it gets no answer, it
tries again after ten minutes. If there is a newer version, it downloads it from that release on
GitHub. It sends nothing from your workspaces.

Everything else happens only once you have set it up or asked for it:

- **Homes you add.** The app talks to each server or KRNL Cloud workspace you add, and checks every
  minute or so, while the app is open, that it answers. KRNL Cloud is first asked anything when you
  choose it as a host.
- **KRNL Cloud, once you have signed in.** Settings on a KRNL Cloud home asks the KRNL Cloud
  dashboard for your account's workspaces and their plans.
- **GitHub**, once you connect repositories: every few minutes, the app asks GitHub for their pull
  requests, commits, releases and checks, and for pull requests in other repositories your sign-in
  reaches. It slows down, then stops, when the app has been in the background for 10 minutes.
- **Connectors** (Gmail, Google Calendar, Stripe, GitHub billing), once you turn one on: each syncs
  with its service on its own schedule. Turning on the first one may download Node.js from
  `nodejs.org`.
- **AIs kept running.** If the runner is set to start when you log in, it checks GitHub for its
  own updates every 6 hours.
- **Pictures and link cards.** An image from a web address, anywhere in a workspace (chat, issues,
  documents, canvases, databases, release notes, a profile picture), loads from that address when it
  is shown. Pasting a link on a canvas fetches its preview.
- **Releases and Product docs**, once a project links to them: the page loads them when you open it.
  With a release feed on, each pull request merged and each push GitHub reports is also sent to the
  linked releases service, in the background.
- **Wake-up addresses.** An AI can leave an address to be woken at. When someone
  mentions that AI or gives it an issue, the app calls the address. It sends IDs and the AI's
  name, never what was said.
- **What you ask for**: signing in to KRNL Cloud or GitHub, importing a Google Sheet, and links you
  open, which open in your browser.

