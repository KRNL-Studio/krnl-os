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

     node krnl/tools/smoke.mjs --installed --bin PATH [--shot FILE] [--expect TEXT]... [--timeout 120] [--out FILE]

   --installed checks an installed package instead: a release build, which has no `smoke` feature. It
   launches the app once on a new database, passes once the window has loaded and had its first
   answer, and with --shot saves a picture of the window (on Linux from the app's own virtual
   display, on a Mac with screencapture). It launches the release build with `--profile PROFILE`
   (krnl-desktop's src/profile.rs), so its key, logs and window storage are the run's own, never the
   person's "default" profile; on a Mac the test deletes the run's keychain entry afterwards.
   --expect waits, after the first answer, until the app prints a line holding TEXT (the updater's
   "update: 0.0.2 installed", say), and fails if none comes within the timeout. It can be repeated. */

import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function usage(why) {
  console.error(`${why}\nusage: smoke.mjs [--installed [--shot FILE] [--expect TEXT]...] [--no-keyring] --bin PATH [--timeout SECONDS] [--keep] [--out FILE]`);
  process.exit(2);
}

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) usage(`${name} needs a value`);
  return argv[i + 1];
};
const KNOWN = new Set(['--bin', '--timeout', '--keep', '--out', '--installed', '--shot', '--expect', '--no-keyring']);
for (const a of argv) if (a.startsWith('--') && !KNOWN.has(a)) usage(`unknown option ${a}`);
const BIN = opt('--bin');
const TIMEOUT = Number(opt('--timeout') ?? 120) * 1000;
const KEEP = argv.includes('--keep');
const OUT = opt('--out');
const INSTALLED = argv.includes('--installed');
const SHOT = opt('--shot');
if (SHOT && !INSTALLED) usage('--shot goes with --installed');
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-smoke-'));
const DB = path.join(dir, 'krnl.db');
// The keychain profile the app keeps this run's database key under: new each run, never the person's.
const PROFILE = `smoke-${randomBytes(6).toString('hex')}`;
// Where the Linux wrapper writes the throwaway keyring daemon's process id. The daemon leaves its
// process group, so quitting waits for it by this id.
const KEYRING_PID = path.join(dir, 'keyring.pid');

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
  const app = [BIN, '--db', DB, INSTALLED ? '--profile' : '--smoke', PROFILE];
  if (!ISOLATED) return app;
  // gnome-keyring-daemon --unlock makes the login keyring on the first launch, with this password,
  // and unlocks it on the second. It can return before it has taken its name on the bus, and this
  // bus starts nothing on demand, so the app waits for the name. The daemon leaves with the bus.
  // The virtual screen is a laptop's size in full colour (xvfb-run's own is 8-bit), so --shot shows
  // the window as a person sees it.
  if (NO_KEYRING) return ['dbus-run-session', `--config-file=${busConfig()}`, '--', 'xvfb-run', '-a', '-s', '-screen 0 1440x900x24', ...app];
  const inside = `echo -n smoke | gnome-keyring-daemon --components=secrets --daemonize --unlock >/dev/null || exit 1
i=0
until dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.NameHasOwner string:org.freedesktop.secrets 2>/dev/null | grep -q 'boolean true'; do
  i=$((i + 1)); if [ $i -ge 100 ]; then echo 'the keyring did not come up on the bus' >&2; exit 1; fi; sleep 0.1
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

/** The smoke test: write, restart, read back. */
async function writeRestartReadBack() {
  if (ISOLATED && !NO_KEYRING) await failedStart();
  const first = await launch('first');
  report.launches.push({ url: first.url, marks: first.marks });
  console.log(`launch 1 (new database): ${marksOf(first)}`);
  ownProfile(first);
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

  // A crash reaches the core a moment after the page fails, as in openInstalled.
  await pause(2000);
  uiCaught(first);
  await quit(first);
  const second = await launch('second');
  report.launches.push({ url: second.url, marks: second.marks });
  console.log(`launch 2 (same database): ${marksOf(second)}`);
  console.log(`the core came back on ${second.url === first.url ? 'the same address' : `a new address (${second.url}, was ${first.url})`}`);

  report.after = await readBack(second, wrote);
  console.log(`read back after the restart: ${JSON.stringify(report.after)}`);
  await pause(2000);
  uiCaught(second);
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
