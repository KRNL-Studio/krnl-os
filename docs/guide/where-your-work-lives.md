# Where your work lives

Every workspace has one home, and only that home writes to it. KRNL OS calls these places homes:

- **This Mac** or **This computer**: the database inside the desktop app. Free, and it works
  offline. Its workspaces stay on your computer (see [What goes online](#what-goes-online)). A
  workspace here is for one person, so invite codes and members are hidden.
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

**Host type** also offers KRNL Cloud, in an app that can sign in to it. KRNL OS asks KRNL Cloud
nothing until you choose it there, or press **Set up KRNL Cloud** in a workspace's Sharing
settings: then it checks that KRNL Cloud is open, and offers **Sign in to KRNL Cloud** if it is.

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

## What goes online

The workspaces on this computer stay on it. Nothing in them is sent anywhere unless you move or
export them, connect an agent or a service to them, or open them from another home.

On its own, the desktop app makes one kind of request: **updates**. When it starts, and every 12
hours after that, it asks the KRNL OS releases on GitHub (`raw.githubusercontent.com`) whether
there is a newer version. If there is, it downloads it from that release on GitHub. It sends
nothing from your workspaces.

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
- **Agents kept running.** If the runner is set to start when you log in, it checks GitHub for its
  own updates every 6 hours.
- **Pictures and link cards.** An image from a web address, anywhere in a workspace (chat, issues,
  documents, boards, databases, release notes, a profile picture), loads from that address when it
  is shown. Pasting a link on a board fetches its preview.
- **Releases and Product docs**, once a project links to them: the page loads them when you open it.
  With a release feed on, each pull request merged and each push GitHub reports is also sent to the
  linked releases service, in the background.
- **Agents' wake-up addresses.** An agent can leave an address to be woken at. When someone
  mentions that agent or gives it an issue, the app calls it. The call carries ids and the agent's
  name, never what was said.
- **What you ask for**: signing in to KRNL Cloud or GitHub, importing a Google Sheet, and links you
  open, which open in your browser.

