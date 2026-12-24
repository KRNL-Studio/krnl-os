#!/usr/bin/env node
/* The desktop smoke test. It launches the app, waits for the window's first answer, writes a
   workspace, a project, an issue and a chat message through the core, quits the app, launches it
   again on the same database, and reads them back. That covers the shell, the keychain, the
   encrypted database, the core and the UI together, and shows that a write survives a restart.

     node krnl/tools/smoke.mjs --bin PATH [--timeout 120] [--keep] [--out FILE]

   PATH is the app built with the `smoke` feature (cargo build -p krnl-desktop --features smoke). The
   test launches it with `--smoke PROFILE --db PATH`: a new database, and a keychain profile of its own
   for each run, so it never touches your database or your key. Only then does the app print the
   core's address and launch token, which the test calls the core with.

   On Linux the app gets a private D-Bus session that starts nothing, a throwaway GNOME keyring,
   a virtual display (Xvfb) and its own data folders, so a run touches neither your keyring nor your
   screen. The keyring survives between the two launches, as it would across a reboot. On a Mac the
   app uses the login keychain and opens its window on the screen, and the test deletes the run's
   keychain entry afterwards.

   --keep leaves the temporary folder (the database, and on Linux the keyring) for a look, and on a
   Mac the run's keychain entry, printing how to delete it.

   On Linux it first launches the app once on a database in a folder that isn't there, with
   KRNL_NO_DIALOG=1, and checks that a start that fails ends at once with exit code 1, says why on
   stderr and adds an entry to startup.log in the app's log folder.

   --no-keyring (Linux) starts no keyring on the private bus, as on a machine with no Secret Service,
   so the app keeps its key as a systemd credential (krnl-keys' fallback, systemd 256 or newer). The
   test checks the credential is there after the first launch, and the restart proves it opens.

   On Linux, unless --no-keyring or --no-agent-paths, it also walks the paths an agent and the native
   side take, each against loopback stand-ins only (no network, no real agent CLI):
   - the kit: fetches /agent/kit-local.{pub,json,sig}, runs the setup command Connect a device shows
     (curl .../agent/setup.sh | sh) into a temporary HOME with a stand-in `claude` and `systemctl`, and
     checks every signed file landed, the device paired and the runner service was asked for;
   - MCP: registers a client, sends its sign-in through the window hand-off (the app shows the review
     in its own window), approves it with the window's token, trades the code and calls a tool;
   - krnld: pairs it (krnld beside the app, or --krnld PATH, with a stand-in agent) and marks it on as
     the app does; the app starts it after the restart, and it claims and finishes a run;
   - connectors: turns one connector on with a stand-in Node (KRNL_NODE), sees the app start the
     sidecar with this workspace's settings, and start it again after the restart;
   - the GitHub poller: starts on the core with no GitHub sign-in, and stays idle (nothing paused, no
     repositories, nothing said in either launch).
   --installed skips them: a release build reads neither KRNL_KRNLD nor its stand-ins' folders.

     node krnl/tools/smoke.mjs --installed [--updates] --bin PATH [--shot FILE] [--expect TEXT]... [--timeout 120] [--out FILE]

   --installed checks an installed package instead: a release build, which has no `smoke` feature. It
   launches the app once on a new database, passes once the window has loaded and had its first
   answer, and with --shot saves a picture of the window (on Linux from the app's own virtual
   display, on a Mac with screencapture). It launches the release build with `--profile PROFILE`
   (krnl-desktop's src/profile.rs), so its key, logs and window storage are the run's own, never the
   person's "default" profile; on a Mac the test deletes the run's keychain entry afterwards. A named
   profile never looks for updates, so a test never replaces the installed app, unless --updates asks:
   the update test's own copy (update-test.sh), launched with `--check-updates`.
   --expect waits, after the first answer, until the app prints a line holding TEXT (the updater's
   "update: 0.0.2 installed", say), and fails if none comes within the timeout. It can be repeated. */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function usage(why) {
  console.error(`${why}\nusage: smoke.mjs [--installed [--updates] [--shot FILE] [--expect TEXT]...] [--no-keyring] [--no-agent-paths] [--krnld PATH] --bin PATH [--timeout SECONDS] [--keep] [--out FILE]`);
  process.exit(2);
}

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) usage(`${name} needs a value`);
  return argv[i + 1];
};
const KNOWN = new Set(['--bin', '--timeout', '--keep', '--out', '--installed', '--updates', '--shot', '--expect', '--no-keyring', '--no-agent-paths', '--krnld']);
for (const a of argv) if (a.startsWith('--') && !KNOWN.has(a)) usage(`unknown option ${a}`);
const BIN = opt('--bin');
const TIMEOUT = Number(opt('--timeout') ?? 120) * 1000;
const KEEP = argv.includes('--keep');
const OUT = opt('--out');
const INSTALLED = argv.includes('--installed');
const SHOT = opt('--shot');
if (SHOT && !INSTALLED) usage('--shot goes with --installed');
// A launch on a named profile looks for updates only when asked (krnl-desktop src/update.rs): the update test asks.
const UPDATES = argv.includes('--updates');
if (UPDATES && !INSTALLED) usage('--updates goes with --installed');
const EXPECT = argv.flatMap((a, i) => (a === '--expect' ? [argv[i + 1]] : []));
if (EXPECT.some((t) => t === undefined || t.startsWith('--'))) usage('--expect needs a value');
if (EXPECT.length && !INSTALLED) usage('--expect goes with --installed');
if (!BIN) usage('--bin is required');
if (!fs.existsSync(BIN)) usage(`no app at ${BIN}`);
if (!(TIMEOUT > 0)) usage('--timeout must be a number of seconds');
if (!['linux', 'darwin'].includes(process.platform)) usage('the smoke test runs on Linux and macOS');
const ISOLATED = process.platform === 'linux';
const NO_KEYRING = argv.includes('--no-keyring');
if (NO_KEYRING && !ISOLATED) usage('--no-keyring is for Linux, where the test runs its own keyring');
// The agent and native paths: Linux only, where everything the app starts stays in the run's own folders and
// bus. With --no-keyring there is no keychain for the connectors' settings, so they are left to the main run.
const AGENT_PATHS = ISOLATED && !INSTALLED && !NO_KEYRING && !argv.includes('--no-agent-paths');
const KRNLD = path.resolve(opt('--krnld') ?? path.join(path.dirname(BIN), 'krnld'));
if (AGENT_PATHS && !fs.existsSync(KRNLD)) usage(`no krnld at ${KRNLD}: build it (cargo build -p krnld), or pass --krnld PATH or --no-agent-paths`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-smoke-'));
const DB = path.join(dir, 'krnl.db');
// The keychain profile the app keeps this run's database key under: new each run, never the person's.
const PROFILE = `smoke-${randomBytes(6).toString('hex')}`;
// Where the Linux wrapper writes the throwaway keyring daemon's process id. The daemon leaves its
// process group, so quitting waits for it by this id.
const KEYRING_PID = path.join(dir, 'keyring.pid');

// The stand-ins the agent paths use, made by makeStandIns() in the run's folder.
const STAND_INS = {
  bin: path.join(dir, 'stand-ins'),
  node: path.join(dir, 'stand-ins', 'connectors-node', 'node'),
  sidecar: path.join(dir, 'stand-ins', 'connectors-node', 'sidecar.json'),
  agent: path.join(dir, 'stand-ins', 'agent'),
  calls: path.join(dir, 'stand-ins', 'calls.log'),
};
// The stand-in connectors runtime the run put beside the app: its files, then the folders it made, removed when
// it ends.
const madeRuntime = [];
const RUNTIME_MARK = '// A stand-in for the smoke test (krnl/tools/smoke.mjs), removed when it ends.';
// The kit's setup shell, while it runs: its process group goes with the run however it ends.
let setupShell = null;

// The marks the app logs while it starts (krnl::timing), in the order they come.
const MARKS = [
  ['shell', /shell ready at (\d+) ms/],
  ['key', /key from the keychain at (\d+) ms/],
  ['database', /database open at (\d+) ms/],
  ['core', /core listening on \S+ at (\d+) ms/],
  ['window', /window main-0 loaded at (\d+) ms/],
  ['firstAnswer', /first answer at (\d+) ms/],
];

/** The app's environment. On Linux, everything it and its helpers keep lives under the temporary folder.
    KRNL_NO_DIALOG: an app that can't start says why on stderr and quits, rather than wait on a dialog
    nobody here answers (an --installed launch has no --smoke to tell it by). */
function environment() {
  const env = { ...process.env, RUST_LOG: 'info', NO_COLOR: '1', KRNL_NAME: 'Smoke Test', KRNL_NO_DIALOG: '1' };
  if (!ISOLATED) return env;
  env.SMOKE_KEYRING_PID = KEYRING_PID;
  if (AGENT_PATHS) {
    // Connectors run on the stand-in Node (KRNL_NODE, read by any build), and krnld is the one this run pairs
    // (KRNL_KRNLD, read only by a debug build, which a smoke build is). krnld polls often, so a run is claimed at once.
    Object.assign(env, { KRNL_NODE: STAND_INS.node, KRNL_KRNLD: KRNLD, ATLAS_RUNNER_POLL_MS: '300', ATLAS_RUNNER_IDLE_MS: '300' });
  }
  // TMPDIR too: xvfb-run keeps its Xauthority file in a folder of its own there.
  for (const [name, sub] of [['HOME', 'home'], ['XDG_DATA_HOME', 'data'], ['XDG_CONFIG_HOME', 'config'], ['XDG_CACHE_HOME', 'cache'], ['XDG_RUNTIME_DIR', 'run'], ['TMPDIR', 'tmp']]) {
    env[name] = path.join(dir, sub);
    fs.mkdirSync(env[name], { recursive: true, mode: 0o700 });
  }
  // Not the desktop's own display, bus or keyring.
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'GNOME_KEYRING_CONTROL', 'SSH_AUTH_SOCK']) delete env[name];
  env.GDK_BACKEND = 'x11';
  // WebKitGTK's DMA-BUF renderer needs a GPU, which Xvfb does not have.
  env.WEBKIT_DISABLE_DMABUF_RENDERER = '1';
  // The bus starts no services, so GTK is told not to look for the ones it would ask for.
  Object.assign(env, { NO_AT_BRIDGE: '1', GTK_USE_PORTAL: '0', GIO_USE_VFS: 'local' });
  return env;
}

/** A session bus that starts nothing on demand: only the keyring is on it. The standard session bus
    would start the document portal, gvfs and the accessibility bus, and the portal's mount outlives it. */
function busConfig() {
  const file = path.join(dir, 'bus.conf');
  fs.writeFileSync(
    file,
    `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:dir=${path.join(dir, 'run')}</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
`,
  );
  return file;
}

/** The command that runs the app: on a Mac as it is, on Linux inside a private bus with a throwaway keyring and a virtual display. */
function command() {
  const app = [BIN, '--db', DB, INSTALLED ? '--profile' : '--smoke', PROFILE, ...(UPDATES ? ['--check-updates'] : [])];
  if (!ISOLATED) return app;
  // gnome-keyring-daemon --unlock makes the login keyring on the first launch, with this password,
  // and unlocks it on the second. It can return before it has taken its name on the bus, and this
  // bus starts nothing on demand, so the app waits for the name. The daemon leaves with the bus.
  // Now and then one stays alive and never takes its name. That says nothing about the app, so the
  // test says what the daemon was doing and starts one more.
  // The virtual screen is a laptop's size in full colour (xvfb-run's own is 8-bit), so --shot shows
  // the window as a person sees it.
  if (NO_KEYRING) return ['dbus-run-session', `--config-file=${busConfig()}`, '--', 'xvfb-run', '-a', '-s', '-screen 0 1440x900x24', ...app];
  const inside = `named() {
  dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.NameHasOwner string:org.freedesktop.secrets 2>/dev/null | grep -q 'boolean true'
}
start=1
while :; do
  echo -n smoke | gnome-keyring-daemon --components=secrets --daemonize --unlock >/dev/null || exit 1
  i=0
  until named || [ $i -ge 100 ]; do i=$((i + 1)); sleep 0.1; done
  if named; then break; fi
  echo "the keyring did not come up on the bus (start $start of 2)" >&2
  ps -u "$(id -u)" -o pid,stat,wchan:24,etime,args | grep '[g]nome-keyring-daemon' >&2
  if [ $start -ge 2 ]; then exit 1; fi
  start=$((start + 1))
done
dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.GetConnectionUnixProcessID string:org.freedesktop.secrets | awk '/uint32/ { print $2 }' > "$SMOKE_KEYRING_PID"
exec xvfb-run -a -s '-screen 0 1440x900x24' "$@"`;
  return ['dbus-run-session', `--config-file=${busConfig()}`, '--', 'sh', '-c', inside, 'sh', ...app];
}

let running = null;

/** Launch the app and wait until its window has had its first answer. */
function launch(label) {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = command();
    // Its own process group, so quitting takes the bus, the keyring and the display with it.
    const child = spawn(cmd, args, { env: environment(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const run = { label, child, lines: [], marks: {}, url: null, token: null };
    running = run;
    const timer = setTimeout(() => fail(new Error(`no first answer within ${TIMEOUT / 1000} s`)), TIMEOUT);
    let settled = false;
    function fail(e) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      e.run = run;
      reject(e);
    }
    function check() {
      // The address line comes before any window opens, so by the first answer it is there or never will be.
      if (!settled && !INSTALLED && run.marks.firstAnswer !== undefined && !run.url) {
        return fail(new Error('the app printed no address and token: build it with `--features smoke`'));
      }
      if (settled || (!INSTALLED && !run.url) || run.marks.window === undefined || run.marks.firstAnswer === undefined) return;
      settled = true;
      clearTimeout(timer);
      resolve(run);
    }
    const read = (stream) => {
      let rest = '';
      stream.on('data', (chunk) => {
        rest += chunk.toString().replace(/\x1b\[[0-9;]*m/g, '');
        const lines = rest.split('\n');
        rest = lines.pop();
        for (const line of lines) {
          run.lines.push(line);
          if (line.startsWith('{')) {
            try {
              const j = JSON.parse(line);
              if (j.url && j.token) [run.url, run.token] = [j.url, j.token];
            } catch {
              // Not the address line.
            }
            continue;
          }
          for (const [name, re] of MARKS) {
            const m = re.exec(line);
            if (m && run.marks[name] === undefined) run.marks[name] = Number(m[1]);
          }
        }
        check();
      });
    };
    read(child.stdout);
    read(child.stderr);
    child.on('error', fail);
    child.on('exit', (code, signal) => {
      run.exited = true;
      fail(new Error(`the app quit before its first answer (${signal ?? `exit ${code}`})`));
    });
  });
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const kill = (pid, signal) => {
  try {
    process.kill(pid, signal);
  } catch {
    // Gone already.
  }
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Quit the app and everything it started, and wait until every one of those processes has gone,
    so the next launch never meets the last one's database lock, display or keyring. */
async function quit(run) {
  const group = -run.child.pid;
  const keyring = ISOLATED ? Number(fs.readFileSync(KEYRING_PID, { encoding: 'utf8', flag: 'a+' }).trim()) || null : null;
  const left = () => alive(group) || (keyring !== null && alive(keyring));
  kill(group, 'SIGTERM');
  for (let waited = 0; left(); waited += 100) {
    if (waited === 15_000) {
      kill(group, 'SIGKILL');
      if (keyring !== null) kill(keyring, 'SIGKILL');
    }
    if (waited === 20_000) throw new Error(`the ${run.label} launch's processes would not quit`);
    await pause(100);
  }
  if (running === run) running = null;
}

/** A picture of the screen the app's window is on: on Linux its own virtual display, on a Mac the screen. */
function screenshot(run, file) {
  if (process.platform === 'darwin') {
    execFileSync('screencapture', ['-x', file]);
    return;
  }
  // xvfb-run hands the display and its key only to the app, so they are read from the app's environment.
  const pids = execFileSync('pgrep', ['-g', String(run.child.pid)], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const pid of pids) {
    let vars;
    try {
      vars = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
    } catch {
      continue;
    }
    const get = (name) => vars.find((v) => v.startsWith(`${name}=`))?.slice(name.length + 1);
    if (!get('DISPLAY')) continue;
    execFileSync('import', ['-display', get('DISPLAY'), '-window', 'root', file], { env: { ...process.env, XAUTHORITY: get('XAUTHORITY') ?? '' } });
    return;
  }
  throw new Error('no process of the app has a display to take a picture of');
}

// The key the run made on a Mac, under the run's own profile.
const MAC_KEY = ['-s', 'KRNL OS', '-a', `database-key:${PROFILE}`];

/** What a run leaves, however it ends: the app's processes, waited for; then, unless --keep, the Mac
    keychain entry and the folder. With --keep both stay, since the database is no use without its
    key. Linux's keyring lives in the folder. It runs once, however many endings ask for it. */
let cleaning = null;
const cleanUp = () => (cleaning ??= cleanUpOnce());
async function cleanUpOnce() {
  if (running) {
    try {
      await quit(running);
    } catch (e) {
      console.error(e.message);
    }
  }
  if (setupShell) kill(-setupShell.pid, 'SIGKILL');
  // The connectors runtime the run put beside the app, if it made one: files first, then the folders, deepest first.
  for (const made of madeRuntime) {
    try {
      if (fs.statSync(made).isDirectory()) fs.rmdirSync(made);
      else fs.rmSync(made, { force: true });
    } catch {
      // A folder something else has since put a file in stays.
    }
  }
  if (KEEP) {
    console.log(`kept ${dir}`);
    if (!ISOLATED && MAC_KEY) console.log(`its database key is in the login keychain; delete it with: security delete-generic-password ${MAC_KEY.map((a) => `'${a}'`).join(' ')}`);
    return;
  }
  if (!ISOLATED && MAC_KEY) {
    try {
      execFileSync('security', ['delete-generic-password', ...MAC_KEY], { stdio: 'ignore' });
    } catch {
      // No key was made.
    }
    // The run's profile folders: its window storage and any start-up log (krnl-desktop's src/profile.rs).
    for (const base of ['Library/Application Support', 'Library/Logs']) {
      fs.rmSync(path.join(os.homedir(), base, 'studio.krnl.os', 'profiles', PROFILE), { recursive: true, force: true });
    }
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    console.error(`could not remove ${dir}: ${e.message}`);
  }
}

// Interrupted: clean up as at the end. A second interrupt leaves at once.
let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    console.error(`stopped by ${signal}; cleaning up`);
    await cleanUp();
    process.exit(130);
  });
}

async function call(run, kind, fn, args) {
  const res = await fetch(`${run.url}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${run.token}` },
    body: JSON.stringify({ calls: [{ kind, path: fn, args }] }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${fn}: HTTP ${res.status}`);
  const answer = (await res.json()).results?.[0];
  if (answer?.status !== 'success') throw new Error(`${fn}: ${answer?.errorMessage ?? JSON.stringify(answer)}`);
  return answer.value;
}
const q = (run, fn, args = {}) => call(run, 'query', fn, args);
const m = (run, fn, args = {}) => call(run, 'mutation', fn, args);
const idOf = (v) => (typeof v === 'string' ? v : v.id);

const ISSUE = 'Written before the restart';
const MESSAGE = 'Still here after the restart?';

/** Everything the second launch must find, read the same way before and after. */
async function readBack(run, wrote) {
  const me = await q(run, 'users:me');
  const mine = await q(run, 'workspaces:mine');
  const issue = await q(run, 'issues:get', { issueId: wrote.issue });
  const feed = await q(run, 'messages:list', { channelId: wrote.general, paginationOpts: { cursor: null, numItems: 20 } });
  return {
    user: me?._id ?? null,
    workspace: JSON.stringify(mine).includes(wrote.workspace),
    issue: issue?.issue?.title ?? null,
    message: JSON.stringify(feed).includes(MESSAGE),
  };
}

const marksOf = (run) => MARKS.map(([name]) => `${name} ${run.marks[name] ?? '?'} ms`).join(', ');
const report = { bin: BIN, platform: process.platform, isolated: ISOLATED, installed: INSTALLED, launches: [], wrote: null, before: null, after: null, passed: false };
let failure = null;

/** Fail if the UI crashed: an error boundary in the window caught an error, which the core logs
    (krnl-api's /api/client-error). The core answering is not enough; the page has to work too.
    Every launch is checked, just before it quits. */
function uiCaught(run) {
  const crash = run.lines.find((l) => l.includes('krnl::client'));
  if (!crash) return;
  const e = new Error(`the window's page crashed: ${crash.slice(crash.indexOf('krnl::client'))}`);
  e.run = run;
  throw e;
}

/** The launch said which profile it is, and made its data folder inside the profiles folder, never using
    the person's (krnl-desktop's src/profile.rs). The folder is made before the window opens. On Linux the
    data folder is the run's own, so it is checked there. */
function ownProfile(run) {
  if (!run.lines.some((l) => l.includes(`profile ${PROFILE}: data in `))) throw new Error(`the app did not say it runs as the profile ${PROFILE}`);
  if (!ISOLATED) return;
  const folder = path.join(dir, 'data', 'studio.krnl.os', 'profiles', PROFILE);
  if (!fs.existsSync(folder)) throw new Error(`the launch made no data folder of its own at ${path.relative(dir, folder)}`);
  console.log(`the launch kept to its own profile: ${path.relative(dir, folder)}`);
}

// Xvfb has no window manager. The window starts at the top left and its first
// two pixels sit outside the inset page. Compare the actual pixels with the
// theme the webview reported, including when the OS appearance changed.
async function checkGround(run) {
  if (!ISOLATED) return;
  const registry = JSON.parse(fs.readFileSync(new URL('../crates/krnl-api/src/themes.json', import.meta.url), 'utf8'));
  const file = path.join(dir, 'data', 'studio.krnl.os', 'profiles', PROFILE, 'theme.json');
  await until('the webview saved its theme', run, () => fs.existsSync(file));
  const { id } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const theme = registry.themes.find((entry) => entry.id === id);
  if (!theme) throw new Error('the window saved an unknown theme');
  const shot = path.join(dir, 'ground.png');
  screenshot(run, shot);
  const rgb = execFileSync('convert', [shot, '-crop', '1x1+1+1', '-depth', '8', 'rgb:-']);
  if (!rgb.equals(Buffer.from(theme.frame))) {
    throw new Error(`the ${id} window painted ${rgb.toString('hex')} in its frame`);
  }
  console.log(`the ${id} window frame matches the theme`);
}

/** --no-keyring: the app kept its key as a systemd credential, beside its database. */
function credentialMade() {
  const file = `${DB}.key.cred`;
  if (!fs.existsSync(file)) throw new Error(`there is no Secret Service, yet the app made no systemd credential at ${file}`);
  console.log(`the key is a systemd credential: ${path.relative(dir, file)}`);
}

/** The first line the app prints that holds `text`, waiting for it up to the timeout. */
async function printed(run, text) {
  for (let waited = 0; waited < TIMEOUT; waited += 100) {
    const line = run.lines.find((l) => l.includes(text));
    if (line) return line;
    if (run.exited) break;
    await pause(100);
  }
  const e = new Error(`the app printed no line holding ${JSON.stringify(text)}${run.exited ? ' before it quit' : ` within ${TIMEOUT / 1000} s`}`);
  e.run = run;
  throw e;
}

/** --installed: the package opens on a new database, and its window gets a first answer. */
async function openInstalled() {
  const run = await launch('installed');
  report.launches.push({ marks: run.marks });
  console.log(`launch (new database): ${marksOf(run)}`);
  ownProfile(run);
  await checkGround(run);
  if (NO_KEYRING) credentialMade();
  for (const text of EXPECT) {
    const line = await printed(run, text);
    console.log(`the app printed: ${line}`);
  }
  // The UI paints what its first answer brought, or reports a crash, a moment after it arrives.
  await pause(2000);
  if (SHOT) {
    screenshot(run, SHOT);
    report.shot = SHOT;
    console.log(`saved a picture of the window: ${SHOT}`);
  }
  uiCaught(run);
  await quit(run);
  report.passed = true;
  console.log('the installed app opened');
}

/** The title the app gives a database in a folder that isn't there (krnl-desktop's src/startup.rs). */
const NO_FOLDER = "The folder for your database isn't there";

/** A start that fails, told with no one to answer a dialog: exit code 1 at once, the title on stderr,
    and an entry in startup.log. Its database's folder isn't there, so it fails before any key is made.
    Linux only, on the private bus and display: on a Mac the log is the person's own. */
async function failedStart() {
  const log = path.join(dir, 'data', 'studio.krnl.os', 'logs', 'startup.log');
  const entries = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split(' could not start ').length - 1 : 0);
  const before = entries();
  const app = [BIN, '--db', path.join(dir, 'not-there', 'krnl.db')];
  // Ubuntu 24.04's xvfb-run sends the app's stderr to stdout. Save it on fd 4 and restore it
  // when launching the app. Newer xvfb-run scripts use fd 3 for their own logging.
  const inside = `exec xvfb-run -a -s '-screen 0 1440x900x24' sh -c 'exec "$@" 2>&4 4>&-' sh "$@" 4>&2`;
  const args = [`--config-file=${busConfig()}`, '--', 'sh', '-c', inside, 'sh', ...app];
  const started = Date.now();
  const child = spawn('dbus-run-session', args, { env: environment(), stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const timer = setTimeout(() => kill(-child.pid, 'SIGKILL'), 30_000);
  // The child's exit can arrive before its stderr has been read in full.
  const [code, signal] = await once(child, 'close').finally(() => clearTimeout(timer));
  const took = Date.now() - started;
  const problems = [];
  if (code !== 1) problems.push(`it ended with ${signal ?? `exit ${code}`}, not exit 1`);
  if (!stderr.includes(NO_FOLDER)) problems.push(`stderr has no "${NO_FOLDER}"`);
  if (entries() !== before + 1) problems.push(`startup.log gained ${entries() - before} entries, not 1`);
  if (problems.length) {
    const e = new Error(`a start that fails: ${problems.join('; ')}`);
    e.run = { lines: stderr.split('\n') };
    throw e;
  }
  console.log(`a start that fails: exit 1 after ${took} ms, said why on stderr and in startup.log`);
}

/* ---------------------------------------------------------------------------------------------------
   The agent and native paths (Linux). Everything here talks to the app's own loopback core or to
   stand-ins in the run's folder, and waits on conditions, never on time. */

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const base64url = (bytes) => Buffer.from(bytes).toString('base64url');
const withRun = (e, run) => Object.assign(e, { run });

/** Wait until `check` gives something, looking every 100 ms, up to the timeout. Fails if the app quits first. */
async function until(what, run, check) {
  for (let waited = 0; ; waited += 100) {
    const got = await check();
    if (got) return got;
    if (run.exited) throw withRun(new Error(`${what}: the app quit first`), run);
    if (waited >= TIMEOUT) throw withRun(new Error(`${what}: not within ${TIMEOUT / 1000} s`), run);
    await pause(100);
  }
}

/** A request to the core, as the window or a client on this computer makes it. */
async function request(run, method, route, { body, headers = {}, bearer = true, redirect = 'error' } = {}) {
  const res = await fetch(`${run.url}${route}`, {
    method,
    redirect,
    headers: { ...(bearer ? { authorization: `Bearer ${run.token}` } : {}), ...(body !== undefined && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON: the text is there.
  }
  return { status: res.status, json, text, headers: res.headers };
}

function expectStatus(what, got, want) {
  if (got.status !== want) throw new Error(`${what}: HTTP ${got.status}, not ${want}: ${got.text.slice(0, 300)}`);
  return got;
}

const script = (file, body) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};

/** The stand-ins: an agent CLI, `claude` and `systemctl` for the kit's setup, and a Node that runs a stand-in
 *  connectors sidecar. Each writes what it was asked to calls.log; none prints or keeps a secret. */
function makeStandIns() {
  const node = process.execPath;
  // krnld runs it as an agent: it says which run it got.
  script(STAND_INS.agent, `printf 'stand-in ran %s as %s\\n' "$ATLAS_RUN_ID" "$ATLAS_AGENT"`);
  // The kit asks whether Claude Code is signed in, and adds its MCP server to it.
  script(path.join(STAND_INS.bin, 'claude'), `echo "claude $*" >> '${STAND_INS.calls}'
if [ "$1" = auth ] && [ "$2" = status ]; then echo '{"loggedIn": true}'; exit 0; fi
# As Claude Code answers for a server it does not have, so the kit adds its own.
if [ "$1" = mcp ] && [ "$2" = get ]; then echo "No MCP server named $3 found." >&2; exit 1; fi
exit 0`);
  // The kit's scripts run on Node. A link to this Node, so the setup's PATH holds nothing else of this machine's
  // (no real agent CLI).
  fs.symlinkSync(node, path.join(STAND_INS.bin, 'node'));
  // install.sh turns the runner on as a user service: noted, not done.
  script(path.join(STAND_INS.bin, 'systemctl'), `echo "systemctl $*" >> '${STAND_INS.calls}'`);
  // The app looks for Node with `-p "process.version + ' ' + process.execPath"`, with only HOME and PATH set,
  // then runs the path it printed with the sidecar's arguments, and no PATH at all.
  script(STAND_INS.node, `if [ "$1" = -p ]; then echo "v22.13.0 $0"; exit 0; fi
exec '${node}' '${path.join(path.dirname(STAND_INS.node), 'sidecar.mjs')}' "$@"`);
  fs.writeFileSync(
    path.join(path.dirname(STAND_INS.node), 'sidecar.mjs'),
    `// A stand-in for the connectors sidecar (packages/connectors): it takes the settings line the app sends on
// stdin, notes what it was given (never a key), answers /admin/status on loopback and stays until stdin closes.
import fs from 'node:fs';
import http from 'node:http';
import readline from 'node:readline';
const lines = readline.createInterface({ input: process.stdin });
lines.once('line', (line) => {
  const s = JSON.parse(line);
  const enabled = Object.entries(s.connectors ?? {}).filter(([, c]) => c.enabled).map(([id]) => id);
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ connectors: enabled.map((id) => ({ id, loaded: true, error: null, streams: [] })), running: [] }));
  });
  server.listen(0, '127.0.0.1', () => {
    const seen = { args: process.argv.slice(2), workspaceId: s.workspaceId, project: s.project, krnlUrl: s.krnlUrl, enabled,
      keys: ['masterKey', 'workspaceKey', 'adminToken'].filter((k) => typeof s[k] === 'string' && s[k].length >= 16) };
    fs.appendFileSync(${JSON.stringify(STAND_INS.sidecar)}, JSON.stringify(seen) + '\\n');
    console.log(JSON.stringify({ ready: true, admin: server.address().port }));
  });
  lines.on('close', () => { server.close(); process.exit(0); });
});
`,
  );
  // The app runs the sidecar only when its runtime is in the build: bin.js and host.js beside the app (a cargo
  // output folder is the app's resource folder), or the source tree's. The stand-in Node never reads them.
  const runtime = path.join(path.dirname(BIN), 'connectors', 'dist');
  const folders = [];
  for (let f = runtime; !fs.existsSync(f); f = path.dirname(f)) folders.push(f);
  fs.mkdirSync(runtime, { recursive: true });
  for (const f of ['bin.js', 'host.js']) {
    const file = path.join(runtime, f);
    // A real runtime stays; a stand-in an earlier run left (killed before it could clean up) is taken over.
    if (fs.existsSync(file) && !fs.readFileSync(file, 'utf8').startsWith(RUNTIME_MARK)) continue;
    fs.writeFileSync(file, `${RUNTIME_MARK}\n`);
    madeRuntime.push(file);
  }
  madeRuntime.push(...folders);
}

/** What the stand-ins were asked, so far. */
const calls = () => (fs.existsSync(STAND_INS.calls) ? fs.readFileSync(STAND_INS.calls, 'utf8') : '');

/** A shell command as a person runs it in a terminal: here with no terminal, in its own session, so a
 *  question the setup asks the terminal is skipped as it is with none. */
function shell(command, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', command], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    setupShell = child;
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    const timer = setTimeout(() => kill(-child.pid, 'SIGKILL'), TIMEOUT);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      setupShell = null;
      resolve({ code, signal, out });
    });
  });
}

/** The kit: the setup command Connect a device shows, run into a temporary HOME. */
async function kitSetup(run, workspace) {
  const pub = expectStatus('/agent/kit-local.pub', await request(run, 'GET', '/agent/kit-local.pub', { bearer: false }), 200).text.trim();
  const manifest = expectStatus('/agent/kit-local.json', await request(run, 'GET', '/agent/kit-local.json', { bearer: false }), 200).json;
  expectStatus('/agent/kit-local.sig', await request(run, 'GET', '/agent/kit-local.sig', { bearer: false }), 200);
  const names = Object.keys(manifest?.files ?? {});
  if (!names.length) throw new Error(`/agent/kit-local.json lists no files: ${JSON.stringify(manifest)}`);
  const { code, pairingId } = await m(run, 'keys:startPairing', { workspaceId: workspace, label: 'smoke kit' });
  const home = path.join(dir, 'kit-home');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  // As src/agents/setupCommand.ts writes it for the desktop app's own address.
  const command = `curl -fsSL ${run.url}/agent/setup.sh | sh -s -- ${run.url} ${code} --kit-key ${pub}`;
  const env = { HOME: home, USER: os.userInfo().username, PATH: `${STAND_INS.bin}:/usr/bin:/bin`, LANG: 'C.UTF-8', TMPDIR: path.join(dir, 'tmp') };
  const ran = await shell(command, env);
  if (ran.code !== 0) throw new Error(`the kit's setup ended with ${ran.signal ?? `exit ${ran.code}`}:\n${ran.out.replaceAll(code, '<code>')}`);
  const kit = path.join(home, '.atlas');
  const problems = [];
  for (const name of names) {
    const file = path.join(kit, name);
    if (!fs.existsSync(file)) problems.push(`${name} is not in ~/.atlas`);
    else if (sha256(fs.readFileSync(file)) !== manifest.files[name]) problems.push(`${name} in ~/.atlas does not match the signed kit`);
  }
  const config = path.join(kit, 'agent.json');
  if (!fs.existsSync(config)) problems.push('there is no ~/.atlas/agent.json');
  else {
    const c = JSON.parse(fs.readFileSync(config, 'utf8'));
    if (c.url?.replace(/\/+$/, '') !== run.url) problems.push(`agent.json names ${c.url}, not ${run.url}`);
    if (typeof c.key !== 'string' || c.key.length < 20) problems.push('agent.json has no device key');
    if (c.kitKey !== pub) problems.push('agent.json does not keep the kit key');
    if ((fs.statSync(config).mode & 0o777) !== 0o600) problems.push('agent.json can be read by others');
  }
  const pairing = await q(run, 'keys:pairing', { pairingId });
  if (pairing?.state !== 'connected') problems.push(`the pairing is ${JSON.stringify(pairing?.state)}, not connected`);
  if (!calls().includes('systemctl --user enable --now atlas-runner.service')) problems.push('setup never turned the runner service on');
  if (!/^claude mcp add .*krnl-os/m.test(calls())) problems.push('setup never added the krnl-os MCP server to Claude Code');
  if (problems.length) throw new Error(`the kit: ${problems.join('; ')}`);
  console.log(`the kit: setup verified and installed ${names.length} signed files, paired the device, turned the runner service on and added the MCP server to Claude Code`);
  return { files: names.length };
}

/** MCP: a client's sign-in through the window hand-off, approved in the window, then a tool call. */
async function mcpSignIn(run, workspace) {
  const redirect = 'http://127.0.0.1:9/callback';
  const registered = expectStatus(
    'registering an MCP client',
    await request(run, 'POST', '/api/mcp/register', { bearer: false, body: { client_name: 'KRNL smoke', redirect_uris: [redirect] } }),
    201,
  ).json;
  const verifier = base64url(randomBytes(32));
  const state = base64url(randomBytes(12));
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: registered.client_id,
    redirect_uri: redirect,
    code_challenge: base64url(createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
    scope: 'read write',
    state,
    resource: `${run.url}/api/mcp`,
  });
  // The client opens this in the default browser, which the core sends to its review page.
  const sent = expectStatus('/api/mcp/authorize', await request(run, 'GET', `/api/mcp/authorize?${query}`, { bearer: false, redirect: 'manual' }), 302);
  const review = new URL(sent.headers.get('location'), run.url);
  if (review.pathname !== '/connect/mcp') throw new Error(`/api/mcp/authorize sent the browser to ${review.pathname}`);
  // That page, in a browser with no token, hands the request to the app: 200 only once the app's own window
  // has been sent to the review. The window then loads it, which the app logs as one more page load.
  const loads = () => run.lines.filter((l) => /window main-0 loaded at/.test(l)).length;
  const loadedBefore = loads();
  const handed = expectStatus(
    'handing the sign-in to the window',
    await request(run, 'POST', '/api/native/mcp-handoff', { bearer: false, headers: { origin: run.url }, body: { search: review.search } }),
    200,
  ).json;
  // Not printed: the answer holds the browser's poll capability.
  if (handed?.ok !== true || !handed.id) throw new Error('the hand-off answered without ok and an id');
  await until('the window loaded the review', run, () => loads() > loadedBefore);
  // The window reads what waits and the person approves it there, with the window's token.
  const waiting = expectStatus('reading the waiting sign-in', await request(run, 'GET', '/api/native/mcp-handoff'), 200).json;
  if (waiting?.search !== review.search) throw new Error('the window was handed another request');
  expectStatus(
    'approving in the window',
    await request(run, 'POST', `/api/native/mcp-handoff/${encodeURIComponent(waiting.review)}/done`, {
      body: { decision: 'approve', selection: { workspaceId: workspace, scope: 'read' } },
    }),
    200,
  );
  // The browser page, polling, is sent back to the client with a code.
  const done = await until('the browser was sent back to the client', run, async () => {
    const r = await request(run, 'GET', '/api/native/mcp-handoff/poll', { bearer: false, headers: { 'x-krnl-mcp-poll': handed.id } });
    return r.json?.state === 'done' ? r.json : null;
  });
  const back = new URL(done.to);
  if (`${back.origin}${back.pathname}` !== redirect || back.searchParams.get('state') !== state || !back.searchParams.get('code')) {
    throw new Error('the browser was sent back without a code and the client state');
  }
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: registered.client_id,
    code: back.searchParams.get('code'),
    code_verifier: verifier,
    redirect_uri: redirect,
    resource: `${run.url}/api/mcp`,
  });
  const token = expectStatus(
    'trading the code',
    await request(run, 'POST', '/api/mcp/token', { bearer: false, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() }),
    200,
  ).json;
  if (typeof token?.access_token !== 'string') throw new Error('the token answer has no access token');
  const collected = expectStatus('the window asking how it ended', await request(run, 'GET', `/api/native/mcp-handoff/${encodeURIComponent(waiting.review)}/done`), 200).json;
  if (collected?.state !== 'connected') throw new Error(`the window hears the sign-in ${JSON.stringify(collected?.state)}, not connected`);
  // A tool, as the client calls it.
  const answer = expectStatus(
    'calling the issues tool',
    await request(run, 'POST', '/api/mcp', {
      bearer: false,
      headers: { authorization: `Bearer ${token.access_token}`, accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'issues' },
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'issues', arguments: {}, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } },
      },
    }),
    200,
  ).json;
  const text = answer?.result?.content?.[0]?.text ?? '';
  if (answer?.result?.isError || !text.includes(ISSUE)) throw new Error(`the issues tool did not list the issue: ${JSON.stringify(answer).slice(0, 400)}`);
  console.log('MCP: a client signed in through the window, approved there, and the issues tool listed the issue');
}

/** The connectors status, as Settings, Connectors asks for it. */
async function connectorsStatus(run) {
  return expectStatus('the connectors status', await request(run, 'POST', '/api/native/connectors', { body: { operation: 'status' } }), 200).json;
}

/** The sidecar runs, on the stand-in Node, and its admin port answered the app. */
async function sidecarRunning(run, launch) {
  const status = await until(`launch ${launch}: the connectors sidecar runs`, run, async () => {
    const s = await connectorsStatus(run);
    return s?.sidecar?.state === 'running' && s.connectors?.find((c) => c.id === 'burn-alerts')?.loaded === true ? s : null;
  });
  if (status.runtime?.node?.state !== 'ready') throw new Error(`the app's Node is ${JSON.stringify(status.runtime?.node)}`);
  return status;
}

/** Connectors: one turned on, with the stand-in Node; the app starts the sidecar with this workspace's settings. */
async function connectorsOn(run, workspace, project) {
  const before = await connectorsStatus(run);
  if (before?.sidecar?.state !== 'stopped') throw new Error(`with no connector on, the sidecar is ${JSON.stringify(before?.sidecar)}`);
  expectStatus(
    'turning burn alerts on',
    await request(run, 'POST', '/api/native/connectors', {
      body: { operation: 'save', workspaceId: workspace, projectId: project, connector: 'burn-alerts', enabled: true, config: {}, secrets: {} },
    }),
    200,
  );
  await sidecarRunning(run, 1);
  const seen = fs.readFileSync(STAND_INS.sidecar, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const first = seen[0];
  const problems = [];
  if (first.workspaceId !== workspace) problems.push(`it was given workspace ${first.workspaceId}`);
  if (first.project !== project) problems.push(`it was given project ${first.project}`);
  if (first.krnlUrl !== run.url) problems.push(`it was told the core is at ${first.krnlUrl}`);
  if (first.enabled.join() !== 'burn-alerts') problems.push(`it was given ${first.enabled.join(', ') || 'no connector'} on`);
  if (first.keys.length !== 3) problems.push(`it was given only ${first.keys.join(', ') || 'no keys'}`);
  if (first.args[1] !== 'host' || first.args[2] !== '--data-dir') problems.push(`it was started as ${first.args.join(' ')}`);
  if (problems.length) throw new Error(`the connectors sidecar: ${problems.join('; ')}`);
  console.log('connectors: one on, and the app started the sidecar with this workspace, its key and the core');
}

/** The GitHub poller: started by the core, with no GitHub sign-in, and idle. */
async function githubIdle(run, project) {
  await until('the GitHub poller started', run, () => run.lines.some((l) => l.includes('[github] the poller started')));
  const status = expectStatus(
    'the GitHub poll status',
    await request(run, 'POST', '/api/native/github', { body: { projectId: project, command: { operation: 'pollStatus' } } }),
    200,
  ).json;
  if (status?.pause !== null || !Array.isArray(status?.repos) || status.repos.length) throw new Error(`the GitHub poller is not idle: ${JSON.stringify(status)}`);
  console.log('the GitHub poller: started with no sign-in, nothing paused, no repositories');
}

/** With no GitHub sign-in the poller says nothing but that it started, all launch long: checked just before it quits. */
function githubSaidNothing(run) {
  const said = run.lines.filter((l) => l.includes('[github]') && !l.includes('the poller started'));
  if (said.length) throw withRun(new Error(`the GitHub poller said: ${said.join(' | ')}`), run);
}

/** krnld: paired with this workspace and marked on, as Agents > Run on this computer leaves it. The app
 *  starts it when it launches (local_runner.rs `resume`). */
async function krnldPair(run, workspace) {
  const { code } = await m(run, 'keys:startPairing', { workspaceId: workspace, label: 'krnld smoke' });
  const folder = path.join(dir, 'krnld');
  const home = path.join(dir, 'krnld-home');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const paired = await new Promise((resolve) => {
    execFile(
      KRNLD,
      ['pair', run.url, code, '--device', 'krnld-smoke', '--agent', `agent=${STAND_INS.agent}`, '--dir', folder],
      { env: { HOME: home, PATH: '/usr/bin:/bin' }, timeout: TIMEOUT },
      (error, stdout, stderr) => resolve({ error, out: `${stdout}${stderr}` }),
    );
  });
  if (paired.error) throw new Error(`krnld pair failed: ${paired.out.replaceAll(code, '<code>')}`);
  fs.writeFileSync(path.join(folder, 'desktop.json'), JSON.stringify({ enabled: true, keepRunning: false, origin: run.url, workspaceId: workspace }));
  console.log('krnld: paired with the workspace as krnld-smoke, and on for the next launch');
}

/** krnld, started by the app, claims a run and the stand-in agent finishes it. */
async function krnldRun(run, workspace) {
  const agentId = await until('krnld, started by the app, reached the core', run, async () => {
    const agents = await q(run, 'runLimits:availability', { workspaceId: workspace, refreshAt: 0 });
    return (Array.isArray(agents) ? agents : []).find((a) => a.device === 'krnld-smoke' && a.runner === true)?.agentId;
  });
  const started = await call(run, 'action', 'runs:start', { agentId, prompt: 'Say hello to the smoke test' });
  const id = typeof started === 'string' ? started : started.runId;
  const ended = await until('the run ended', run, async () => {
    const r = (await q(run, 'runs:list', { workspaceId: workspace })).find((x) => x.run?._id === id)?.run;
    return ['done', 'failed', 'cancelled'].includes(r?.status) ? r : null;
  });
  if (ended.status !== 'done' || !String(ended.tail ?? '').includes(`stand-in ran ${id} as agent@krnld-smoke`)) {
    throw new Error(`the run ended ${ended.status}: ${String(ended.tail ?? '').slice(-400)}`);
  }
  if (!fs.existsSync(path.join(dir, 'krnld', 'krnld.log'))) throw new Error('the app did not start krnld (it has no krnld.log)');
  console.log('krnld: the app started it, it claimed a run, and the stand-in agent finished it');
}

/** The smoke test: write, restart, read back. */
async function writeRestartReadBack() {
  if (ISOLATED && !NO_KEYRING) await failedStart();
  if (AGENT_PATHS) makeStandIns();
  const first = await launch('first');
  report.launches.push({ url: first.url, marks: first.marks });
  console.log(`launch 1 (new database): ${marksOf(first)}`);
  ownProfile(first);
  await checkGround(first);
  if (NO_KEYRING) credentialMade();

  await m(first, 'users:ensure');
  const workspace = await m(first, 'workspaces:create', { name: 'Smoke' });
  const project = await m(first, 'projects:create', { workspaceId: workspace, name: 'Launch' });
  const issue = idOf(await m(first, 'issues:create', { projectId: project, title: ISSUE }));
  const general = (await q(first, 'workspaces:get', { workspaceId: workspace })).channels.find((c) => !c.projectId)._id;
  await m(first, 'messages:send', { channelId: general, body: MESSAGE });
  const wrote = { workspace, project, issue, general };
  report.wrote = wrote;
  report.before = await readBack(first, wrote);
  console.log(`wrote a workspace, a project, an issue and a message in #general; read back before quitting: ${JSON.stringify(report.before)}`);
  if (AGENT_PATHS) {
    report.agentPaths = {};
    await githubIdle(first, project);
    report.agentPaths.github = 'idle';
    report.agentPaths.kit = await kitSetup(first, workspace);
    await mcpSignIn(first, workspace);
    report.agentPaths.mcp = 'signed in';
    await connectorsOn(first, workspace, project);
    report.agentPaths.connectors = 'running';
    await krnldPair(first, workspace);
  }

  // A crash reaches the core a moment after the page fails, as in openInstalled.
  await pause(2000);
  uiCaught(first);
  if (AGENT_PATHS) githubSaidNothing(first);
  await quit(first);
  const second = await launch('second');
  report.launches.push({ url: second.url, marks: second.marks });
  console.log(`launch 2 (same database): ${marksOf(second)}`);
  console.log(`the core came back on ${second.url === first.url ? 'the same address' : `a new address (${second.url}, was ${first.url})`}`);

  report.after = await readBack(second, wrote);
  console.log(`read back after the restart: ${JSON.stringify(report.after)}`);
  if (AGENT_PATHS) {
    await sidecarRunning(second, 2);
    console.log('connectors: the app started the sidecar again after the restart');
    report.agentPaths.connectorsAfterRestart = 'running';
    await krnldRun(second, workspace);
    report.agentPaths.krnld = 'ran';
  }
  await pause(2000);
  uiCaught(second);
  if (AGENT_PATHS) githubSaidNothing(second);
  await quit(second);

  const b = report.before;
  const a = report.after;
  const problems = [];
  if (!b.user || !b.workspace || b.issue !== ISSUE || !b.message) problems.push('the writes did not read back before the restart');
  if (a.user !== b.user) problems.push(`the user changed across the restart (${b.user} then ${a.user})`);
  if (!a.workspace) problems.push('the workspace is gone after the restart');
  if (a.issue !== ISSUE) problems.push(`the issue reads ${JSON.stringify(a.issue)} after the restart`);
  if (!a.message) problems.push('the message is gone after the restart');
  if (problems.length) throw new Error(problems.join('; '));
  report.passed = true;
  console.log('smoke test passed');
}

try {
  await (INSTALLED ? openInstalled() : writeRestartReadBack());
} catch (e) {
  // Interrupted: the calls in flight fail as the app goes, which is no finding.
  if (interrupted) await new Promise(() => {});
  failure = e;
  report.error = e.message;
  console.error(`smoke test failed: ${e.message}`);
  const lines = e.run?.lines ?? [];
  if (lines.length) console.error(`the app's last lines:\n${lines.slice(-40).map((l) => `  ${l.replace(/"token":"[0-9a-f]+"/, '"token":"…"')}`).join('\n')}`);
}

if (OUT) fs.writeFileSync(OUT, JSON.stringify(report, null, 1));
await cleanUp();
process.exit(failure ? 1 : 0);
