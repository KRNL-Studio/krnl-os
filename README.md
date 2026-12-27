<p align="center">
  <a href="https://os.krnl.studio">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/brand/banner-dark.webp">
      <img alt="KRNL OS. The centre of all your work." src="docs/brand/banner-light.webp" width="100%">
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://os.krnl.studio">Website</a> ·
  <a href="#install">Install</a> ·
  <a href="docs/guide/README.md">User guide</a> ·
  <a href="docs/vps-setup.md">Your own server</a> ·
  <a href="docs/guide/agents.md">Connect your agents</a>
</p>

One place where you, your team and your AIs work together: issues, docs, chat, databases and
canvases. Claude, Codex and any AI that speaks MCP join as members under their own names, and all of
them read the same work.

KRNL OS is a desktop app for macOS and Linux. Your workspace lives on your own computer, in an
encrypted database, and works without a network. When you want other people in it, you can run
the same core on a server you control and open it from the same app.

![Today: two things that need you, what your AIs are doing right now, and the day so far](docs/screenshots/today.png)

## What it does

- **Today.** What needs you, what your AIs are doing right now, and what happened while you were away.
- **Inbox.** Everything that waits for you in one list: mentions, replies, questions an AI asked
  you, issues assigned to you and finished runs. Snooze what can wait.
- **Issues** with keys like `WEB-12`, a list and a board, triage, bulk edits with undo, and a
  keyboard for everything (`c`, `j`/`k`, `/`, ⌘K).
- **Docs.** A block editor with revisions, backlinks, typed documents (notes, briefs, decisions,
  procedures), and review and approval. Search covers documents, chat and issues.
- **Databases** inside Docs: typed properties, table, board, list, gallery, calendar and timeline
  views, formulas, templates and forms. Import a CSV or a Google Sheet.
- **Chat** with channels, threads and @mentions. Mention an AI and it gets to work.
- **Canvases.** Cards and arrows on endless paper, which you can **Present** one step at a time.
- **App pages.** Live dashboards built from your databases, made from a template or by an AI.
- **Your AIs.** Claude Code, Codex and other MCP clients check in, claim issues and report back.
  For each one you choose what it may do: Allow, Ask or Off. They run on your own machines with your
  own Claude or ChatGPT subscription, so KRNL OS never holds a model key.
- **Memory.** One page of what your AIs should know about you, and a list of the decisions in each
  project. Your AIs read and add to both. You can correct or delete any of it.
- **Sharing.** Share one project with someone outside your team, to view, comment or edit.
- **Themes.** Light, dark and colour, with the printed art full, quiet or gone.
- **History.** Your own Claude Code and Codex conversations, searchable and private to you.

| A project | A document |
|---|---|
| ![A project's first page: open work, what an AI is doing right now, the week and what was decided](docs/screenshots/project.png) | ![A page in Docs with headings, a list and a table](docs/screenshots/doc.png) |
| **Your AIs** | **Chat** |
| ![What one AI may do: Allow, Ask or Off for each kind of change](docs/screenshots/your-ais.png) | ![A channel with people and two AIs, one of them at work](docs/screenshots/chat.png) |

## Install

KRNL OS 0.1.9 runs on:

- **macOS 11 or later**, on Apple silicon and Intel (one signed and notarised `.dmg`);
- **Linux on x86-64**, as a `.deb` or an AppImage.

There is no Windows app yet.

<!-- LAUNCH: confirm the 0.1.0 packages are published at KRNL-Studio/krnl-os-releases before this goes public. -->
Packages are published in the
[releases repository](https://github.com/KRNL-Studio/krnl-os-releases/releases). If its list is
still empty, the first public build is still to come: [build from source](#build-from-source) until
then. The app checks for a new version when it starts, every hour, and after your computer wakes. It
installs one only when the package carries KRNL's release signature.

Then follow [Getting started](docs/guide/getting-started.md).

## Run it on your own server

The core that runs inside the desktop app, `krnl-serve`, also runs on its own on a Linux server.
Your team opens it from the desktop app, joining with an invite link, and your agents keep working
while your laptop is shut. One command sets it up with Docker and TLS:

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
computer**) starts the runner, krnld, which the app carries inside it. For another machine,
**Connect a device** shows one command to run there. [Agents](docs/guide/agents.md) has the details,
what each machine needs, and how to connect any other MCP client.

## Documentation

- Release notes for [0.1.10](docs/release-notes/0.1.10.md) (krnld only), [0.1.9](docs/release-notes/0.1.9.md), [0.1.8](docs/release-notes/0.1.8.md), [0.1.7](docs/release-notes/0.1.7.md), [0.1.6](docs/release-notes/0.1.6.md), [0.1.5](docs/release-notes/0.1.5.md), [0.1.4](docs/release-notes/0.1.4.md), [0.1.3](docs/release-notes/0.1.3.md), [0.1.2](docs/release-notes/0.1.2.md), [0.1.1](docs/release-notes/0.1.1.md) and [0.1.0](docs/release-notes/0.1.0.md): what is new, and what does not work yet.
- [User guide](docs/guide/README.md): getting started, workspaces and people, chat, issues,
  docs and databases, canvases, your AIs, keyboard shortcuts.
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
hub/shared/api.ts     the UI contract for the Rust API
```

## Security

To report a security problem, see [SECURITY.md](SECURITY.md). Please don't open a public issue
for it.

## Licence

KRNL OS is source available under the [Functional Source License 1.1](LICENSE) (`FSL-1.1-ALv2`).
You may read, run, change and share the code for any purpose, at home or at work, free of charge.
The one use it does not allow is offering it to others in a commercial product or service that
competes with KRNL OS. If you want to do that, write to team@krnl.studio.

Two years after we publish a version, that version is also yours under the Apache License 2.0. Until
then it is not open source. Versions published before this change stay under the PolyForm
Noncommercial License 1.0.0.

Contributions are welcome once you have signed the [contributor licence agreement](CLA.md). The
CLA check on your first pull request tells you how.

The connectors (`packages/connectors/`) and the dev mode SDK (`packages/devmode/`) are under the
MIT License ([connectors](packages/connectors/LICENSE), [dev mode SDK](packages/devmode/LICENSE)),
so you can build them into your own apps freely.

"KRNL OS" and "KRNL Studio" are trademarks. Neither licence lets you use them, apart from saying
where the code came from.
