# krnld, the runner

krnld is the helper on each machine (`krnl/crates/krnld`). It runs agents and shells in real terminals, and it
is the runner: it claims the KRNL OS runs addressed to the machine's agents and runs each in one of its
terminals, so a person can watch it, and it serves a run's KRNL OS tools itself (`krnld mcp`, below).

**The Node device kit is deprecated** (`hub/public/agent/`: `atlas-runner.mjs`, `atlas-mcp.mjs` and the
hooks). On macOS and Linux, use krnld. The kit is not removed yet, because removing it would break people:

- Windows has no krnld build, so the kit is still the only way to run agents there.
- An interactive Claude Code or Codex session that a person starts themselves (not a run) still reaches KRNL
  OS through the kit's MCP server and hooks that `atlas-setup` wires in.

It gets fixes only. Remove it once krnld ships for Windows and wires interactive
sessions to `krnld mcp`.

## Pairing

```sh
krnld pair <home address> <code>            # the code from Agents > Connect a device
krnld pair <home address> -                 # the same, with the code read from stdin
krnld homes                                 # the homes paired here, and what each runner is doing
krnld unpair <home address>
krnld rehome <old address> <new address>    # the same home at another port keeps its key
krnld pin-core <home address> <socket>      # reach the app's own core only through its socket
```

`pair` trades the one-time code for a device key through the home's `POST /api/pair`, as the Node kit does. It
asks Claude Code and Codex whether they are installed and signed in (`claude auth status`, `codex login
status`, which start no session) and tells the home, which makes their agents. `--device NAME` names the
device (the host name by default), `--projects DIR` sets the folder edit runs work in, and `--agent
TOOL=PROGRAM` adds an agent of your own that runs PROGRAM with the prompt as its argument. A paired device
speaks only as the tools at it, so TOOL is one of `claude-code`, `claude`, `codex`, `cursor`, `gemini`,
`opencode` or `agent`. Given `-` for the code, `pair` reads it from the first line of stdin, so a program
that pairs krnld for you (the desktop app does) never puts it in a command line, where other accounts on the
computer could read it.

Get a fresh setup command and run it on the same computer to renew a device. With its config intact,
krnld sends its current key as the bearer on the pairing request to the same home. A code from the
same owner in the same workspace replaces the key and keeps the device name and agents. The old key
stops working. If you lost the config or are moving to another computer, revoke the old device in
Settings > Devices before reusing its name. An invitation never transfers agents.

The desktop app also gives `pair` `--core-socket PATH`: its core's Unix socket, in a folder only your account
can open. That home is then reached only through the socket, never over TCP: polling, claims, reports, live
updates and each run's KRNL OS tools (`krnld mcp --core-socket`) all go through it. Before each use krnld checks
that the socket is one your account owns, in folders no other account can change, and that the process on the
other end runs as you. So whatever else holds the core's port while the app is closed never sees the device key
and cannot hand krnld work. `pin-core` gives a pairing an older app made over TCP its socket; the app runs it on
first start after an update. The path always comes from the app, never from whatever answers at the address.
Pairing the same home again keeps its socket. Only a plain http home at this computer's own address takes one.

A home is kept in a config of its own, in krnld's state folder: `homes/<host>[-<port>].json`, so one machine
can be paired with its own KRNL OS and a hosted one at once. The Node kit kept one `~/.atlas/agent.json` per
machine, and the last pairing won. The config holds the key, so it is mode 600 in a folder of mode 700, and
krnld refuses to load it otherwise. The OS keychain is not used: a service started at login must read the key
without a person there to unlock anything. Pairing again keeps the folders, agents of your own and limits an
earlier pairing set. A home is reached over https, or over plain http only at this computer's own address
(127.0.0.1, localhost or [::1]): the key comes back in the answer.

## Running

```sh
krnld serve --runner                        # runs agents for every home paired here
krnld serve --runner --home <address>       # for one of them
krnld serve --runner --config FILE          # for one config of the Node kit's shape
krnld service install --runner              # the same, as a login service (launchd or systemd --user)
krnld service install --runner --home <address>   # a login service for one home
```

Each runner writes what it is doing to `status.json` in its state folder beside its config
(`homes/.<file>.krnld/status.json`): `starting` until it first reaches its home, `idle`, `running` with the
number of runs, `error` with the reason (the home does not answer, or it refused the key), and `stopped`.
`krnld homes --json` lists them, with no key. A home that refuses the key stops its runner and its runs, not
the terminals, nor the runners of other homes.

## A run's KRNL OS tools (`krnld mcp`)

Every Claude Code or Codex run that krnld starts is given krnld itself as its MCP server: `krnld mcp
--keep-out <the config's folder>`, in the CLI's `--mcp-config` (Claude Code) or `mcp_servers.krnl-os` (Codex),
as the path of the running krnld. So a run has its KRNL OS tools on a machine with krnld and no device kit.

`krnld mcp` speaks MCP over stdio, as `atlas-mcp.mjs` does: the same tools (`krnl/crates/krnl-mcp/tools.json`),
the same instructions, and each call sent to the home's `POST /api/agent` as the run, with the run's own token
(`ATLAS_RUN_TOKEN`) and its agent's name as the default caller. A chat run gets the chat tools, an edit run the
edit tools, as the home allows. Uploads (`board_image`, `db_row_file`) read the file on this machine and refuse a
link, anything that is not a file, and anything in a folder that holds a device key (`~/.atlas` and each
`--keep-out`). Calls run one at a time, in the order they came; everything else is answered at once. It refuses
to start outside a run (no `ATLAS_RUN_ID` or `ATLAS_RUN_TOKEN`), so it never speaks with the device key by
itself.

## In the desktop app

Agents (and Settings > Devices) show **Agents on this Mac** in the desktop app (`hub/src/agents/LocalRunner.tsx`,
`krnl/crates/krnl-desktop/src/local_runner.rs`). **Run agents on this Mac** makes a pairing code, runs `krnld
pair` against the app's own core, then runs `krnld serve --runner --home <core>` as the app's child. The app
starts it again if it stops by itself, and gives up after three quick failures in a row and shows the reason. It
stops krnld when the app quits, and starts it again with the app next time. The app's krnld runs with
`--with-parent`, so it stops by itself if the app is killed rather than quit. **Start at login** instead installs
the `krnld-desktop` login service from a copy of the binary in krnld's folder, so an app update never replaces a
running service's file. krnld's folder is `krnld/` beside the database.

On a signed-in HTTPS home (a server or KRNL Cloud), the app checks the saved address in the keychain.
It asks that home for a full-access pairing code and pipes the code to the bundled krnld on standard input.
The home picks a free device name when it spends the code. It tries the computer name, then `-app`,
`-app-2` and so on up to `-app-99`. If all 100 are taken, pairing fails without spending the code.
Use **Connect a device** and pass a different `--device` name. Older cores use the per-profile
`-desktop-` suffix. An existing pairing keeps its name until you pair again.
Each remote home has its own child and its own `--dir` under `remote-runners/` beside the database.
The app starts enabled children again when it opens. Only the local home offers a login service.

As with manual pairing, krnld keeps the device key in a private file (mode 0600) in `state/homes/` under
its folder. The sign-in stays in the keychain. **Stop** keeps the pairing. Signing out or removing the
home stops the child and deletes its device key here. To revoke the key on the server, use **Revoke** in
Settings > Devices. A revoked runner asks you to turn it on again to pair afresh. On a clean stop the
remote runner tells the home it is offline. An older or unreachable home uses its usual heartbeat timeout.

Each runner pairs with one workspace of its home. Other workspaces can still connect a device by hand.
In a browser or a build without the runner, **Connect a device** is the way to start.

The local core keeps its port from one launch to the next, and moves only when that port is taken. The app remembers
the address it paired krnld with. When the core has moved, the app moves the pairing with `krnld rehome <old>
<new>` (or removes a stale one with `krnld unpair` if it was paired again at the new port) and installs the login
service again with `--home <new>`. So no krnld goes on sending the device key to whatever now listens on the old
port. `rehome` only moves a home to another port or path of the same host, and keeps its socket. A home with a
socket does not care which port the core is on: the core answers on its socket whatever the address says.

## How the desktop release carries krnld

The app finds krnld beside its own executable, where Tauri puts a sidecar. A build without it shows no card, so
it looks as it did before, and Connect a device is the way to run agents. `krnl-release.yml` puts it there:

1. Each build job makes krnld in release mode before bundling: `cargo build --release --locked -p krnld` on
   Linux, and on the Mac for `aarch64-apple-darwin` and `x86_64-apple-darwin`, joined with `lipo -create` into
   `krnld-universal-apple-darwin`, since the app is universal. Tauri builds a universal app one half at a
   time, and each half's build looks for krnld named for that half, so the two halves go there too.
2. It goes in `krnl/crates/krnl-desktop/binaries/krnld-<triple>` (Tauri's sidecar name, ignored by git), and
   the `tauri build` commands take `--config tauri.krnld.conf.json`. That file adds `"externalBin":
   ["binaries/krnld"]` and only the release build reads it, so a development build without the binaries still
   builds. The .deb and the AppImage hold it at `/usr/bin/krnld`, the app at `Contents/MacOS/krnld`.
3. The sign and notarise job signs `Contents/MacOS/krnld` with the Developer ID and the hardened runtime, then
   the app as before. Notarisation refuses an app with an unsigned program inside it.
4. The Linux build checks both packages with `krnl/tools/verify-linux-krnld-packages.sh`. The Mac open
   checks run the universal krnld in both halves. Each must say `krnld <the release's version>`.
   `krnl/tools/check-release-version.test.mjs` fails if a release bundling leaves any of this out.

Connect a device shows a krnld command first. On Linux it is `krnld pair <address> <code> && krnld service install
--runner`, for a machine with krnld on PATH (the app's .deb puts it there). On a Mac, krnld is inside the app and on
no PATH, so the command copies it to `~/.local/bin` (where the install script puts it), then pairs and installs the
service from there: a service run from inside the app would update itself into the signed app and break its
signature. A Mac without the app can use the release installer. Windows uses the device kit.
You can also run `krnld install --ssh <machine>` on a computer with krnld to copy it to another one.

In the desktop app's own workspace, a bundled krnld gives you **Run agents on this Mac**.
The app moves the pairing when its core changes port. A pairing made by hand stays on the old port.

## What macOS says about krnld

macOS tells a person once about each program that starts at login. It is a notice of its own that no app can turn
off, and the person can switch the program off again in **System Settings → General → Login Items & Extensions**.
Three things keep it to once, with the app's name on it:

- **One signature.** `krnld-release.yml` signs both Mac archives with KRNL's Developer ID, as `krnld`, which is how
  the copy inside the app is signed. After an update macOS starts the new file only if it is signed as the old one
  was. An unsigned krnld has another signature in every build, so until 0.1.7 each update was stopped once,
  started again a few seconds later, and announced to the person as new.
- **The app's name.** The service's definition names the app (`AssociatedBundleIdentifiers`, `studio.krnl.os`), so
  the notice and Login Items say KRNL OS. A Mac that has krnld and not the app shows the name on the
  certificate.
- **An update leaves the definition alone.** Only `krnld service install` writes it, and that takes the job out of
  launchd and loads it afresh. A definition from before 0.1.9 therefore gets the app's name at the next install:
  **Start at login** in the app, or **Connect a device**. Until then macOS shows one last notice, at the first signed
  update: "Software from" and the name on the certificate. The updates after it show nothing.

krnld 0.1.9 did change the definition while it took over from an older krnld. macOS then gave the job a new id, launchd
kept asking for the old one, and krnld did not start again (`launchctl print` says `needs LWCR update` and exit code
78). It was offered for six minutes on 26 December 2026. Logging out and in, or a restart, puts such a Mac right. So
does `~/.local/bin/krnld service install --force`, with `--runner` if the service ran agents.
`krnld service status` prints the whole command from 0.1.10 on.

The app says so beside **Start at login**. A krnld that the app runs as its own child, without **Start at login**,
is no login item and brings no notice.

On a tag, and on a rehearsal started from `main`, each Mac archive must hold a krnld that passes
`krnl/tools/krnld-mac-check.sh` when it is read back out: signed by the expected team as `krnld`, with the hardened
runtime and a timestamp, and naming the app in the definition it writes. A rehearsal of another branch signs nothing.

## Installing krnld

On Linux or macOS without krnld, install it before running the pairing command. Each release
carries `install.sh` beside its archives. These commands install 0.1.10 and check the version.

```sh
curl -fsSL https://github.com/KRNL-Studio/krnl-os-releases/releases/download/krnld-v0.1.10/install.sh | sh
"$HOME/.local/bin/krnld" version
```

If `~/.local/bin` is outside your PATH, use the full path for both commands in **Connect a device**.
For a foreground run, pair once and use `krnld serve --runner --home <address>` in place of the
service install command. Sign in to Codex or Claude Code as the user running krnld before pairing.

The address names the version, because krnld releases are never the releases repository's "latest" (that is the
desktop app). `krnl/tools/krnld-assets.mjs` writes the script from `krnl/tools/krnld-install.sh` when it lays out
the release, filling in that release's version, its address, the SHA-256 of each archive and the release key.
The script:

1. picks the archive for the machine (Linux or macOS, x86-64 or ARM) and downloads it over HTTPS (with curl,
   which refuses a redirect to anything else, or wget);
2. refuses it unless its SHA-256 is the one written into the script, so it trusts exactly what the archive
   download trusts, GitHub over HTTPS;
3. if `minisign` is installed, also checks the archive's `.sig` against KRNL's release key (`0D5AD7D70F58B556`)
   and that the signature names this archive and version, and refuses it otherwise. Without minisign it says it
   checked the SHA-256 only;
4. copies the new krnld into `~/.local/bin` (or `KRNLD_INSTALL_DIR`) under a temporary name, runs it there
   (not from the temporary folder, which many Linux servers mount noexec) and checks it says
   `krnld <version>`. Only then does it rename it to `krnld`, replacing any krnld there. One that fails is
   removed;
5. prints the next step: `krnld pair <address> <code> && krnld service install --runner`.

`KRNLD_INSTALL_FROM=<folder>` installs from a folder holding the release's files instead of downloading, which
is how `krnl/tools/release-files-test.sh` runs it.

## What is not done

- An interactive session that a person starts themselves still uses the kit's MCP server and hooks (see the
  deprecation note at the top). `krnld mcp` serves runs only.
