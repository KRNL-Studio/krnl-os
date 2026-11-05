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
| `krnl-keys` | The database key in the OS keychain. |
| `krnl-api` | The functions the UI calls, `/api/rpc`, the realtime pass and websocket, the UI's files. `krnl-serve` runs it without a window. |
| `krnl-desktop` | The Tauri app: keychain, core, windows. |

## Run it

Large build output goes to the data disk on the ROG:

```bash
export CARGO_TARGET_DIR=/mnt/rog-data/Media/krnl-desktop/target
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
  cargo build -p krnl-api --bin krnl-serve
  node tools/side-by-side/run.mjs --core $CARGO_TARGET_DIR/debug/krnl-serve [--module issues,messages] [--out FILE]
  ```

  It starts the core itself on a new database, as a new person, and exits 1 if any call differs.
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
- `tools/memory.mjs` sums the memory of a process and everything it started (the core and its
  WebKit processes), counting shared pages once.
