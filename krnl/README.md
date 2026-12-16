# krnl: KRNL OS's core, in Rust

Rohit decided on 5 November 2026 to rebuild KRNL OS's core in Rust, under the same React UI
(KOB-165). This workspace is that core. The architecture decision doc is in KRNL OS Build
knowledge: "KRNL OS desktop and the Rust core: architecture decision (KOB-165)".

The hosted app keeps running on the TypeScript backend in `../hub` until this core replaces it,
module by module. The core speaks the same `/api/rpc` protocol, so the UI does not change.

## Crates

| Crate | What it is |
|---|---|
| `krnl-core` | Ids (today's format, on UUIDv7), the hybrid logical clock, access proofs (`Visible<T>`, `Walk`), errors. No IO. |
| `krnl-store` | The encrypted database (SQLCipher), rows, indexes, migrations, the change log sync sends, issue number blocks, live-update tracking. |
| `krnl-docs` | Documents: today's ProseMirror schema and BlockNote blocks, and each doc as Yjs data in y-prosemirror's layout, so two devices' edits merge. No IO. `tools/docs-oracle` checks it against today's code. |
| `krnl-keys` | The database key in the OS keychain, or on Linux with no Secret Service, a systemd credential beside the database, bound to the machine and the user. |
| `krnl-api` | The functions the UI calls, `/api/rpc`, the realtime pass and websocket, the UI's files. `krnl-serve` runs it without a window. |
| `krnl-desktop` | The Tauri app: keychain, core, windows. |

## Adding a table or an index

Several sessions port modules at once, so each module owns its part of the schema:

1. A new table is one line in the `tables!` list in `crates/krnl-core/src/id.rs`, in alphabetical
   order of its name, with the number today's backend gives it (`hub/server/engine/registry.ts`).
2. Its rows and indexes come from a migration in your module's own file under
   `crates/krnl-store/src/schema/`, named `<module>/<nnn>-<what>`, with the Convex indexes it
   declares in the same file. A new file adds one line to `SCHEMAS` in `schema/mod.rs`.
3. Never edit or rename a migration that has run anywhere, or one another module owns. A database
   records each migration by name and runs the ones it has not.

A path the core has not ported yet stops with `unported!("module:function")`, which the UI shows as
"not in the desktop app yet". `grep -rn 'unported!(' crates` lists what is left.

## Run it

Large build output can go to a bigger disk:

```bash
export CARGO_TARGET_DIR=/path/to/big-disk/krnl-target
```

Tests:

```bash
cargo test --workspace --exclude krnl-desktop
```

The desktop app, with two windows on one database (build the UI first):

```bash
(cd ../hub && npm run build:desktop)
cargo run -p krnl-desktop -- --windows 2
```

To drive a real window without touching your own data, give it a profile of its own. A debug build
shares your keychain profile and data folder; a profile never does:

```bash
cargo run -p krnl-desktop -- --profile agent
```

`--profile NAME` (lowercase letters, digits and hyphens) keeps the database key and every other key
under the keychain profile NAME, the database, its port file, krnld and connectors in `profiles/NAME`
inside the app's data folder, the start-up log in `profiles/NAME` inside its log folder, and the
window's browser storage in the profile's folder (on a Mac, a store of its own, from macOS 14). A
line in the log at start says which profile runs. It works in a release build too. `--profile default` is
your own; another spelling of it is refused, and so is a `--db` in your own data folder. A profile still
never looks for updates, so it never replaces the installed app under you, unless `--check-updates`
asks (only the update test does, on its own copy). It still shares what belongs to the computer: "keep
agents running" installs a login service (named for the profile), files save to your Downloads folder,
and sign-ins open your own browser. Before macOS 14 a Mac window shares your browser storage.

When it can't start, it says why in a dialog, adds the details to `startup.log` in the app's log
folder, and exits with code 1 once the dialog is answered. Unattended runs set `KRNL_NO_DIALOG=1`
(as `tools/smoke.mjs` and `tools/startup.mjs` do, and `--smoke` implies it): the app then prints the
message and the error to stderr and exits 1 at once, with no dialog to wait on.

The Desktop release workflow builds a `.deb` and an AppImage on Ubuntu 22.04 and a universal
`.dmg` for Apple silicon and Intel. CI installs and opens each package and keeps a picture. The Apple
job signs the app and disk image with the Developer ID, notarises both and staples both tickets.
A pull request or branch dispatch can rehearse these jobs. A pushed `app-v*` tag also signs the
update packages with KRNL's release key, publishes them and tests the live update. The
[release runbook](../docs/release-runbook.md) has the checks and commands.

Locally, on Linux:

```bash
(cd ../hub && npm run build:desktop)
(cd ../packages/connectors && npm ci && npm run build)
(cd crates/krnl-desktop && npx --yes @tauri-apps/cli@2.12.4 build --bundles deb,appimage)
```

Updates: a release build looks for a newer version at start and every 12 hours
(`crates/krnl-desktop/src/update.rs`, Tauri's updater). It installs one only when the package
carries a signature by the key pinned in `tauri.conf.json` (`plugins.updater.pubkey`), bound to the
version it announces. A Mac's .app and an AppImage replace themselves and ask whether to restart; a
`.deb` asks first, since installing it needs an administrator's password. The pinned key is KRNL's
release key (minisign `0D5AD7D70F58B556`, which krnld pins too); its private half is in vault (KRNL
OS, `KRNL_RELEASES_SIGNING_KEY` and its `_PASSWORD`) and in the repository secrets
`TAURI_SIGNING_PRIVATE_KEY` and its `_PASSWORD`. Releases are published in the public repository
`KRNL-Studio/krnl-os-releases` (with the repository secret `KRNL_RELEASES_TOKEN`), and the app reads
`updates/app.json` on that repository's main branch. The daemon uses `updates/krnld.json`. Installing
a release built with these endpoints once moves older installs off the frozen GitHub release assets.
`tools/update-test.sh` proves the updater: it builds 0.0.1 and 0.0.2 with
a key of its own and a release channel on 127.0.0.1, then checks that the installed 0.0.1 refuses
0.0.2 signed with another key, installs it signed with the pinned one, and starts as 0.0.2. The
Desktop release workflow runs it on a clean Linux runner and a clean Mac, and on a tag, once the
release is published, checks that an installed 0.0.1 as people get it updates itself from that
release (`update-test.sh live`).

The core alone, for a browser or the tools below. It prints its address and token; open
`<url>/#krnl=<token>` in a browser:

```bash
cargo run -p krnl-api --bin krnl-serve -- --db /tmp/krnl/krnl.db --key-hex $(openssl rand -hex 32) --ui ../hub/dist-desktop
```

## Tools

- `tools/side-by-side/` runs the same calls against today's backend (the verify skill's instance)
  and this core, compares the answers after normalising ids and times, and reports matches per
  module. Each module has its own script, named after its file in `hub/convex`; a new module adds
  a file there and nothing else. With the verify skill's instance up:

  ```bash
  cargo build -p krnl-api --features test-identities --bin krnl-serve
  node tools/side-by-side/run.mjs --core $CARGO_TARGET_DIR/debug/krnl-serve [--module issues,messages] [--out FILE]
  ```

  It starts the core itself on a new database, as a new person, and exits 1 if any call differs.
  A step can be called by another person (`by('bea', step)`, after `signIn('bea')`), for guests,
  restricted folders and anything else two people see differently. The core serves several people
  only when built with `--features test-identities`, which the desktop app refuses to compile with.
- `tools/gates.mjs` prints which verification gates (G0 to G3 in the master spec) a pull request
  has evidence for. It reads GitHub with `gh`:

  ```bash
  node tools/gates.mjs [PR number | branch] [--body FILE] [--require G0,G1] [--json]
  ```

  - **G0:** Core CI's Linux, Mac and Windows jobs passed on the head commit, and Hub CI's jobs if
    `hub/` changed.
  - **G1:** the description has the side-by-side runner's per-module table and its last line,
    with every call matching. Paste them as the runner prints them.
  - **G2:** the description has a line `hub/convex/<name>.test.ts: N of M ported` for each test
    file ported, where M is that file's number of cases.
  - **G3:** the description has screenshots.

  `--body` checks a draft description before you paste it in. `--require` exits 1 unless every
  gate it names has evidence. The script finds evidence; the reader still judges it.
- `tools/bench.mjs` seeds about 10,000 issues and messages through the normal functions and times
  the calls the issues and chat pages make, against either backend.
- `tools/startup.mjs` launches the desktop app a few times and reports its start-up marks and its
  memory once idle.
- `tools/smoke.mjs` is the desktop smoke test. It launches the app on the built UI and waits for
  the window's first answer. Then it writes a workspace, a project, an issue and a message, quits,
  launches again on the same database, and reads them back. The app must be built with the `smoke`
  feature, and the test launches it with `--smoke PROFILE --db PATH`: a new database, and a keychain
  profile of the run's own, so it never touches yours. Only then does the app print the core's
  address and launch token. A release build with the feature does not compile. On Linux the app runs
  on a throwaway keyring and a virtual display, away from yours; on a Mac the test deletes the run's
  keychain entry afterwards:

  ```bash
  cargo build -p krnl-desktop --features smoke
  node tools/smoke.mjs --bin $CARGO_TARGET_DIR/debug/krnl-desktop
  ```

  The Desktop smoke workflow runs it on Linux for every pull request that changes `krnl/` or `hub/`.
  On the Mac runner it runs on main, from Actions on demand, on every pull request that changes
  `crates/krnl-desktop/` or `crates/krnl-keys/` (the shell and the keychain, where a Mac breaks
  first), and on pull requests labelled `mac smoke`.

  `--installed` checks a package instead, a release build without the feature: it opens the app once
  on a new database, waits for the first answer, and with `--shot FILE` saves a picture of the window.
  It launches the package with `--profile`, so the run keeps to a profile of its own.

  `--no-keyring` (Linux) runs the app with no Secret Service at all, so it keeps its key as a systemd
  credential beside the database, `krnl.db.key.cred` (krnl-keys' fallback, systemd 256 or newer); the
  test checks the credential was made, and
  the restart proves it opens the database. Desktop smoke runs it on Ubuntu 26.04, with
  `cargo test -p krnl-keys -- --ignored`, the fallback's own test against the real `systemd-creds`.
- `tools/memory.mjs` sums the memory of a process and everything it started (the core and its
  WebKit processes), counting shared pages once.
- `tools/export/export.mts` exports one workspace from a KRNL OS Postgres database (the hosted backend)
  to a file the desktop app imports (KOB-190, moving in). It only reads, in one read-only snapshot.
  From `hub/`: `KRNL_EXPORT_DATABASE_URL=... node --import tsx ../krnl/tools/export/export.mts
  --workspace ID --out FILE [--schema atlas]`. A database not on this machine also needs `--remote`.
  It carries every row the cascade map (`hub/convex/lib/purge.ts`) puts in a workspace export, found
  along every link and not read under anyone's access, without the fields the map never exports; the
  members' names, emails and avatars; each page's editor copy; and the stored files with their bytes.
  The file is gzipped JSON Lines, and its footer counts every table in the database, here and there.
  `tools/export/test.sh DIR` is its test: on the verify instance it seeds two workspaces, exports
  both, and checks every row and byte against the database.
