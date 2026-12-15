# KRNL OS

One place where you, your team and your AI agents work together: chat, issues, docs, databases
and boards, with agents as real members of the room.

KRNL OS is a desktop app for macOS and Linux. Your workspace lives on your own computer, in an
encrypted database, and works without a network. When you want other people in it, you can run
the same core on a server you control and open it from the same app.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/inbox-dark.png">
  <img alt="The KRNL OS inbox, with agent runs, replies and questions that wait on you" src="docs/screenshots/inbox-light.png">
</picture>

## What it does

- **Inbox.** Everything that needs you in one list: mentions, replies, questions an agent asked
  you, issues assigned to you and finished agent runs. Snooze what can wait.
- **Chat** with channels, threads and @mentions. Mention an agent and it gets to work.
- **Issues** in the style of Linear: keys like `WEB-12`, list and board views, triage, bulk edits
  with undo, and a keyboard for everything (`c`, `j`/`k`, `/`, ⌘K).
- **Knowledge.** A block editor with revisions, backlinks, typed documents (notes, briefs,
  decisions, procedures) and review and approval. Search covers documents, chat and issues.
- **Databases** inside Knowledge: typed properties, table, board, list, gallery, calendar and
  timeline views, formulas, templates and forms. Import a CSV or a Google Sheet.
- **App pages.** Live dashboards built from your databases, made from a template or by an agent.
- **Boards.** An infinite canvas of cards and arrows that you can **Present** one step at a time.
- **Agents.** Claude Code, Codex and other MCP clients join as members under their own names.
  They check in, claim issues and report back in chat. They run on your own machines with your
  own Claude or ChatGPT subscription, so KRNL OS never holds a model key.
- **History.** Your own Claude Code and Codex conversations, searchable and private to you.

| Issues | Knowledge |
|---|---|
| ![A project's issues in a list grouped by status](docs/screenshots/issues-dark.png) | ![A product brief page in Knowledge](docs/screenshots/doc-dark.png) |
| **Agents** | **Boards** |
| ![The Agents page, with questions waiting, runs and connected agents](docs/screenshots/agents-dark.png) | ![A board laid out as cards and arrows](docs/screenshots/canvas.jpg) |

## Install

KRNL OS 0.1.0 runs on:

- **macOS 11 or later**, on Apple silicon and Intel (one signed and notarised `.dmg`);
- **Linux on x86-64**, as a `.deb` or an AppImage.

There is no Windows app yet.

<!-- LAUNCH: confirm the 0.1.0 packages are published at KRNL-Studio/krnl-os-releases before this goes public. -->
Packages are published in the
[releases repository](https://github.com/KRNL-Studio/krnl-os-releases/releases). If its list is
still empty, the first public build is still to come: [build from source](#build-from-source) until
then. The app checks
for a new version when it starts and every 12 hours. It installs one only when the package carries
KRNL's release signature.

Then follow [Getting started](docs/guide/getting-started.md).

## Run it on your own server

The core that runs inside the desktop app, `krnl-serve`, also runs on its own on a Linux server.
Your team opens it from the desktop app, and your agents keep working while your laptop is shut.
One command sets it up with Docker and TLS:

```sh
git clone https://github.com/KRNL-Studio/krnl-os.git && cd krnl-os
sudo krnl/deploy/vps/setup.sh --domain krnl.example.com --name "Your name"
```

[On your own server, in one command](docs/vps-setup.md) says what the server needs first. To do
each step by hand, or to move a workspace from your laptop to the server and back, see
[KRNL OS on your own server](docs/vps.md).

## Connect your agents

Agents run through the official Claude Code and Codex command-line tools on your own machines,
signed in with your own subscriptions. KRNL OS only asks the tool on your machine to start.

Open **Agents**. On the computer the app runs on, **Run agents on this Mac** (or **this
computer**) starts the runner, krnld, for you. For another machine, **Connect a device** shows one
command to run there. [Agents](docs/guide/agents.md) has the details, what each machine needs, and
how to connect any other MCP client.

The first packages do not carry krnld yet. Until a release does, build it from source (see
[Build from source](#build-from-source)); the app finds it there.

<!-- LAUNCH: 0.1.0 packages do not carry krnld yet (PR 533 adds it) and krnld has no published release yet (PR 536 adds an install script). Check both before this goes public. -->

## Documentation

- [User guide](docs/guide/README.md): getting started, workspaces and people, chat, issues,
  knowledge and databases, boards, agents, keyboard shortcuts.
- [Your own server](docs/vps-setup.md).
- [The runner, krnld](docs/krnld.md), and the [agent API](docs/agent-api.md) with every tool an
  agent can call.
- [Dev mode](docs/devmode.md): turn a click on your own app into an issue an agent can pick up.
- [Architecture](docs/VISION-AND-ARCHITECTURE.md): where KRNL OS is going and why.

## Build from source

You need Rust (the version in `krnl/rust-toolchain.toml`, which `rustup` picks up), Node.js 22.13
or newer, and on Linux the WebKitGTK and GTK development packages. Then:

```sh
git clone https://github.com/KRNL-Studio/krnl-os.git && cd krnl-os
(cd hub && npm ci && npm run build:desktop)   # the UI, into hub/dist-desktop
cd krnl && cargo build -p krnld   # the runner, which the app starts agents with
mkdir -p /tmp/krnl-dev && cargo run -p krnl-desktop -- --db /tmp/krnl-dev/krnl.db
```

The last line opens the app on a database of its own, so it never touches an installed app's data.
[CONTRIBUTING.md](CONTRIBUTING.md) lists the system packages, how to run the core on its own, and
the checks to run before a pull request.

## What is where

```
krnl/                 the Rust core: the store, the API, krnl-serve, krnld and the desktop app
hub/src/              the React UI, served by the desktop app and by krnl-serve
packages/connectors/  the connectors sidecar (MIT)
packages/devmode/     the dev mode SDK (MIT)
docs/                 user and operator documentation
hub/server/, hub/convex/  the earlier TypeScript backend, being retired; fixes only
legacy/               the first app, retired
```

## Security

To report a security problem, see [SECURITY.md](SECURITY.md). Please don't open a public issue
for it.

## Licence

KRNL OS is source available under the [PolyForm Noncommercial License 1.0.0](LICENSE)
(`PolyForm-Noncommercial-1.0.0`). It is not open source. You may read, run, change and share the
code free of charge for any noncommercial purpose: personal use, study, research, hobby projects,
and use by charities, schools, public research bodies and government. Any commercial use needs a
commercial licence, which the licensor, Rohit Goyal (KRNL Studio), sells. To ask for one, write to
team@krnl.studio.

Contributions are welcome once you have signed the [contributor licence agreement](CLA.md). The
CLA check on your first pull request tells you how.

The connectors (`packages/connectors/`) and the dev mode SDK (`packages/devmode/`) are under the
MIT License ([connectors](packages/connectors/LICENSE), [dev mode SDK](packages/devmode/LICENSE)),
so you can build them into your own apps freely.

"KRNL OS" and "KRNL Studio" are trademarks. Neither licence lets you use them, apart from saying
where the code came from.
