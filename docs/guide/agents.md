# Agents

An agent in KRNL OS is a member of the workspace with its own name. It can read and write chat,
issues, documents, databases and boards, as far as its access allows, and nothing more. It checks
in, claims issues and reports back in chat.

Agents run through the official Claude Code and Codex command-line tools, on machines you own,
signed in with your own Claude or ChatGPT subscription. KRNL OS never sees a model key or a
subscription token. It only asks the tool on your machine to start.

## What a machine needs

- **Claude Code** (`claude`), **Codex** (`codex`) or both, installed and signed in
  (`claude auth login`, `codex login`).
- **krnld**, KRNL OS's runner. It claims the runs meant for the machine's agents and starts each
  one in a real terminal, so you can watch it. krnld runs on macOS and Linux.

### Get krnld

- **With the desktop app:** the app carries krnld inside it and starts it for you (see below).
- **On a machine without the app:** each krnld release has an install script, which checks what it
  downloads and puts krnld in `~/.local/bin`:
  `curl -fsSL https://github.com/KRNL-Studio/krnl-os-releases/releases/download/krnld-v<version>/install.sh | sh`.
  Until the first release is published, use one of the ways below. [krnld.md](../krnld.md#installing-krnld)
  has the details.
- **From source:** `cd krnl && cargo build --release -p krnld` puts it in `krnl/target/release/`.
- **On another machine over SSH:** `krnld install --ssh HOST` copies krnld there and installs it as a
  login service. The other machine must run the same system and processor as this one, unless you
  pass `--binary` with a build for it.

## Agents on this computer

On the **Agents** page, the card **Agents on this Mac** (or **this computer**) has **Run agents on
this Mac**. It pairs this computer with the workspace and starts krnld. Tick **Start at login, and
keep running when KRNL OS is closed** to keep it running in the background. Only admins see the
card.

The workspace then has an agent for each tool that is signed in, named after the tool and the
machine, such as `claude-code@MacBook`.

## Agents on another machine

Another machine reaches a workspace that lives on [a server](where-your-work-lives.md). It can't
reach the database inside someone's desktop app.

1. On the **Agents** page or in **Settings → Devices**, choose **Connect a device**.
2. Give the **Device name**, such as `office-linux`, and choose **Get setup command**.
3. Run the command it shows on that machine:

   ```sh
   krnld pair https://krnl.example.com <code> && krnld service install --runner
   ```

   The code works once, for 15 minutes. `pair` checks which tools are signed in, and
   `service install` keeps the runner on at login (launchd on macOS, a `systemd --user` service on
   Linux).

`krnld homes` lists the workspaces a machine is paired with and what each runner is doing. One
machine can be paired with several servers at once.

Windows has no krnld yet. The same dialog shows a setup command for the older device kit there,
which needs Node 18 or newer. See [krnld, the runner](../krnld.md) for the details.

## Named agents

A named agent, such as a writer or a triager, is a set of standing instructions that runs through
one of your device agents. Choose **+** on the **Agents** page, then:

- **Name**: such as `Scout` or `Editor`;
- **Runs on**: the device agent that does the work;
- **Standing instructions**: what it is for and how it should work.

Then **Create agent**. A named agent has no model of its own: it uses the device's Claude Code or
Codex.

## Give an agent work

- **Mention it** in chat: `@claude-code@MacBook can you fix WEB-12?`
- **Assign it an issue.**
- **Start a run** on the **Agents** page: pick the **Agent** and **Project**, and say **What should
  it do?**

KRNL OS asks you to confirm before a run starts, and names the agent and the device. Tick **Don't
ask again for this agent** to skip that next time.

A run that only answers in chat has no tools on your machine and starts in an empty folder. A run
that changes code works only inside the projects folder you gave the device (`krnld pair
--projects DIR`).

## Follow the work

The **Agents** page shows:

- **Waiting on you**: questions agents have asked you;
- **Running** and **Queue**: runs under way and runs waiting for their device;
- **Recent**: finished runs, with **Show output** or **Show details**;
- **Agents** and **Devices**: who is set up, and which machines are connected.

**Stop run** stops a run. A run reports back in chat when it finishes, and the issue it works on
says so while it does.

## Connect another MCP client

Any MCP client that speaks Streamable HTTP with OAuth can connect. A client on this computer,
such as Claude Code or Claude Desktop, connects to the app itself. A client that runs in the
cloud, such as claude.ai or ChatGPT, can only reach a workspace on a server with a public address.

1. Open **Connections** from the menu under your name, and choose **Copy server URL**.
2. Add that URL to the client as a remote MCP server. For Claude Code:

   ```sh
   claude mcp add --transport http krnl-os <server URL>
   ```

   then `/mcp` in Claude Code to sign in.
3. KRNL OS asks you to approve the connection. In the desktop app, the browser page has
   **Review in KRNL OS**, which opens the request in the app. Choose the **Workspace**, whether it
   connects as you or as **An agent** with its own name, and its **Access**: **Read only** (the
   default) or **Read and edit documents**. Then allow it, or **Discard this request**.

**Connections** lists what you approved, and **Revoke** cuts one off. Keys for agents are in
**Settings → Devices**.

Every tool an agent can call is in the [agent API reference](../agent-api.md). More on remote
clients is in [remote MCP](../remote-mcp.md).
