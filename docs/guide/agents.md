# Your AIs

Open **Your AIs** to connect Claude Code, Codex or another AI to a workspace. You can
give each connection different permissions. For example, let one AI draft pages and
another read them without changing anything.

To start work on a computer from inside KRNL OS, [set up a runner](#run-an-ai-on-a-device).

## Connect an AI

1. Choose **Connect an AI** or, if you already have one, **Connect another**.
2. For **Claude Code** or **Codex**, copy the command and run it in a terminal.
   For **Cursor**, follow the instructions shown. For **Other apps**, paste the address
   where the app asks for an MCP server. You can also find it under **More → Copy server URL**.
   An AI that connects from the cloud needs a workspace it can reach online.
3. Sign in through your browser. For a workspace on this computer, choose **Review in KRNL OS**
   to open the request in the desktop app. Only approve a request you just started.
4. Check **Workspace**. By default the AI acts as you, within your access limits.
   Owners and admins can use **Connect as** to switch from **Me** to **An agent**
   for an AI that requests edit access.
   It then has its own name and membership so you can mention it in chat or assign it issues.
5. For a personal connection, **Read only** is selected at first. Choose **Allow read access**
   or, if the AI needs to make changes, **Read and edit** followed by **Allow edit access**.
   For a separate member, check **Its access** before you allow it.
6. Once the AI signs in, select **Choose what it can do**.

## Choose what an AI can do

Select the AI in **Your AIs**. If you manage the connection and it has edit access,
set each kind of change separately. For example, set **Docs** to **Allow**, **Chat** to **Ask** and
**Issues** to **Off**. The AI can then write a page, needs your permission to post a message
and cannot change an issue.

| Setting | What happens |
|---|---|
| **Allow** | The AI can make this kind of change within its existing access. |
| **Ask** | The change waits for you to answer. |
| **Off** | KRNL OS refuses this kind of change. |

At first, **Delete** and **Start agents** are set to **Ask**. The AI must ask before
deleting anything or starting another AI. The other kinds of change start at **Allow**.
A read-only connection has no switches for changes.

### Answer a request

Open **Inbox → Waiting on you** and select the question. Check what the AI sent and
which items it wants to change. On **Today**, choose **See what it sent** if you need
the details.

- **Allow once** lets this request go ahead and keeps the current setting.
- **Always allow this** lets it go ahead and allows future changes of this kind on this connection.
- **No** refuses this request.

An unanswered request expires after a week. Turning the setting **Off** or disconnecting
the AI also ends the request. KRNL OS checks access again when you answer.

Use **Disconnect** to end a connection. **More → Select connections** lets you disconnect
several. **More → Past connections** shows which ones have ended.

## About me

Open **Docs → About me** in the workspace, or type **About me** in **Find**.
AIs connected as you read the same page across your workspaces on this server.
Write one preference per line, such as “Use British English”. Press **Enter** to add
a line or paste a list.

Open the sentence that says who can read the page.

- Choose **Write**, **Ask first** or **Only read** for your AIs on this page.
  With **Ask first**, review each suggestion here and choose **Approve** or **No**.
- Under **What they are told**, choose **Read it** to check the brief an AI gets when
  it starts in this workspace.
- Choose whether to share the page with a workspace. By default only you and your AIs
  can read it. Sharing lets members and their AIs read the whole page. Guests cannot read it.

Old lines fade. Choose **Still true** to confirm a line, edit it in place or choose
**Remove**. **What changed** shows who changed the page and when.

Keep choices about a project in its [Decisions](knowledge.md#decisions) list.

## Switch AIs

Before you stop, ask your AI to leave a hand-off with the work so far, links and next steps.
Ask the next AI connected as you to pick it up. Both need edit access to write or take a note.

Open **Inbox → Everything** and look under **Hand-offs**. To finish one yourself, open it,
record the outcome and choose **Close hand-off**.

## Run an AI on a device

A run is a task KRNL OS starts on a computer you connect. The runner, `krnld`, starts
Claude Code or Codex there, using the sign-in on that computer. Install and sign in to
one or both tools first. Open **Your AIs → More → Agents and runs** to see **Runs**.

### On this computer

In the desktop app, an admin can open **Settings → Devices** and choose
**Run agents on this Mac** or **Run agents on this computer**. This pairs the computer
with the workspace and starts the runner. For a local workspace, tick
**Start at login, and keep running when KRNL OS is closed** before starting the runner
if you want it to work in the background.

### On another computer

The other computer needs to reach [a workspace on a server](where-your-work-lives.md).
It cannot reach the database inside your desktop app.

1. In **Settings → Devices**, choose **Connect a device**.
2. Enter a **Device name**, check its access and choose **Get setup command**.
3. Choose the device's system. Run the command shown on that computer. The code works
   once, for 15 minutes.

On macOS and Linux, the command pairs `krnld` and starts it at login. For a Linux
computer without the runner, [install krnld](../krnld.md#installing-krnld) first.
On Windows, the instructions use the device kit. Run `krnld homes` on a computer with
the runner to see its paired workspaces and what each runner is doing.

### Give an AI work

Mention the AI in chat or assign it an issue. KRNL OS asks before starting a run.
**Don’t ask again for this agent** skips that check next time. To restore it, open
**Runs**, expand **Started without asking** and choose **Ask again**.

You can also choose **Start a run** on **Runs**. Pick the **Agent** and **Project**,
fill in **What should it do?** and choose **Start**. If you need the device owner's
permission, choose **Request**.

When someone asks to use your device, open the request in **Inbox**. **Start it** gives
the AI the KRNL OS tools only. **Start, with my files** also lets it use the shell and
files on your computer as your user account. Check the task before granting that access.

To reuse instructions, choose **New agent** on **Runs**. Enter a **Name**, pick a device
AI under **Runs on** and fill in **Standing instructions (optional)**. Choose **Create agent**.
It uses the device's Claude Code or Codex each time you give it work.

### Follow a run

**Running** shows work under way. **Queue** shows runs waiting for a device.
Look in **Recent** for finished work. Open a run's menu for **Show output** or
**Show details**. Choose **Stop run** to stop work in progress.

See the [agent API reference](../agent-api.md) and [remote MCP](../remote-mcp.md)
for the tools and permissions available to an AI.
