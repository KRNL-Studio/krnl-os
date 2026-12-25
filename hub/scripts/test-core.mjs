// Build the core the hub's tests and the local app use (npm run build:test-core), or take the same one
// another checkout has already built.
//
// A build in a new worktree takes about 4 minutes of processor time and 2 GB of disk, and most worktrees
// never change the core. A finished core is kept under a key made from everything that goes into it. Any
// difference in the source (saved, staged or not), the toolchain or the build settings is another key,
// and so a real build. CI always builds.
//
//   KRNL_TEST_CORE_CACHE=off    always build
//   KRNL_TEST_CORE_CACHE=PATH   keep the finished cores in PATH, not ~/.cache/krnl-test-core
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.realpathSync(path.resolve(import.meta.dirname, '../..'));
const krnl = path.join(root, 'krnl');
const target = path.join(krnl, 'target', 'debug');
const exe = process.platform === 'win32' ? '.exe' : '';
const PROGRAMS = [`krnl-serve${exe}`, path.join('examples', `hub-tests${exe}`)];
const BUILD = [
  'build',
  '--locked',
  '-p',
  'krnl-api',
  '--features',
  'test-identities',
  '--bin',
  'krnl-serve',
  '--example',
  'hub-tests',
];
/** Enough for main and a few branches. Each is 140 MB on a Mac, which clones it for nothing, and 240 MB on Linux. */
const KEEP = 6;

/** What the core is built from: krnl/ and the files it compiles in from outside. */
const SOURCES = ['krnl', 'hub/src/pages/localProfileConfirm.txt', 'hub/shared/uiBlocks.json', 'hub/shared/uiDrawings.json'];
/** Parts of krnl/ the core does not compile. `missing` finds out if that ever stops being true. */
const APART = /^krnl\/(?:tools|deploy|crates\/(?:krnl-desktop|krnld))\/(?!.*Cargo\.toml$)/;
/** Settings that can change what cargo, rustc or a build script makes, and not only what they print. */
const SETTINGS =
  /^(?!CARGO_TERM_|RUST_LOG$|RUST_BACKTRACE$)(?:CARGO|RUST|KRNL_BUILD_|OPENSSL|LIBSQLITE3|SQLCIPHER|SQLITE|PKG_CONFIG|DBUS|CC|CXX|AR|LD|CFLAGS|CXXFLAGS|LDFLAGS|CPATH|SDKROOT|MACOSX_)/;

const run = (program, args, cwd) => spawnSync(program, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
const say = (text) => console.error(`test core: ${text}`);

/** Every file that goes into the key, as paths from the root. Null outside a git checkout. */
function sources() {
  const r = run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SOURCES], root);
  if (r.status !== 0) return null;
  return [...new Set(r.stdout.split('\0'))].filter((file) => file && !APART.test(file)).sort();
}

/** The key of the core this checkout would build now. Null when that cannot be told. */
function keyOf(files) {
  const rustc = run('rustc', ['-vV'], krnl);
  if (rustc.status !== 0) return null;
  const hash = createHash('sha256');
  const add = (name, value) => hash.update(`${name}\0${value.length}\0`).update(value);
  add('build', JSON.stringify([BUILD, process.platform, process.arch, os.release()]));
  add('rustc', rustc.stdout);
  for (const name of Object.keys(process.env)
    .filter((n) => SETTINGS.test(n))
    .sort())
    add(`env ${name}`, process.env[name]);
  // Cargo reads its settings from its own folder and from every folder above the crate. krnl/ is a source.
  const folders = [process.env.CARGO_HOME ?? path.join(os.homedir(), '.cargo')];
  for (let dir = root; ; dir = path.dirname(dir)) {
    folders.push(path.join(dir, '.cargo'));
    if (dir === path.dirname(dir)) break;
  }
  for (const dir of folders) {
    for (const name of ['config.toml', 'config']) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) add('cargo settings', fs.readFileSync(file));
    }
  }
  for (const file of files) {
    const full = path.join(root, file);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) add(file, 'removed');
    else add(file, stat.isSymbolicLink() ? fs.readlinkSync(full) : fs.readFileSync(full));
  }
  return hash.digest('hex');
}

/** Files cargo says it read for these programs (its .d files) that the key does not cover. */
function missing(files) {
  const covered = new Set(files);
  const read = PROGRAMS.flatMap((program) => {
    const list = fs.readFileSync(path.join(target, program.replace(/\.exe$/, '') + '.d'), 'utf8');
    return list
      .split('\n')
      .filter((line) => line.includes(': '))
      .flatMap((line) => line.slice(line.indexOf(': ') + 2).match(/(?:\\.|[^\s\\])+/g) ?? []);
  });
  return [...new Set(read.map((file) => path.relative(root, path.resolve(krnl, file.replaceAll('\\ ', ' ')))))]
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => !covered.has(file));
}

/** Copy beside the place and move it in: a core that is running from there keeps its own file. */
function place(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const part = `${to}.${randomUUID()}`;
  try {
    // Node only clones on Linux. On a Mac it writes the whole file again, which cp's own -c does not.
    const cloned = process.platform === 'darwin' && run('/bin/cp', ['-c', from, part]).status === 0;
    if (!cloned) fs.copyFileSync(from, part, fs.constants.COPYFILE_FICLONE);
    fs.renameSync(part, to);
  } finally {
    fs.rmSync(part, { force: true });
  }
}

function take(kept) {
  if (!PROGRAMS.every((program) => fs.existsSync(path.join(kept, program)))) return false;
  // It must still start here: a system library it links may have gone since.
  if (run(path.join(kept, PROGRAMS[0]), ['--version']).status !== 0) return false;
  for (const program of PROGRAMS) place(path.join(kept, program), path.join(target, program));
  const now = new Date();
  fs.utimesSync(kept, now, now);
  return true;
}

function keep(cache, key) {
  const part = path.join(cache, `part-${randomUUID()}`);
  try {
    for (const program of PROGRAMS) place(path.join(target, program), path.join(part, program));
    fs.rmSync(path.join(cache, key), { recursive: true, force: true });
    fs.renameSync(part, path.join(cache, key));
  } finally {
    fs.rmSync(part, { recursive: true, force: true });
  }
  const old = fs.readdirSync(cache).filter((name) => /^[0-9a-f]{64}$/.test(name));
  const used = (name) => fs.statSync(path.join(cache, name)).mtimeMs;
  for (const name of old.sort((a, b) => used(b) - used(a)).slice(KEEP))
    fs.rmSync(path.join(cache, name), { recursive: true, force: true });
}

const extra = process.argv.slice(2);
const setting = process.env.KRNL_TEST_CORE_CACHE;
const cache = path.resolve(
  setting || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'krnl-test-core'),
);
// Another target folder or more arguments would put something else in the programs' place.
const shared =
  !process.env.CI &&
  setting !== 'off' &&
  !extra.length &&
  !process.env.CARGO_TARGET_DIR &&
  !process.env.CARGO_BUILD_TARGET;
const files = shared ? sources() : null;
const key = files && keyOf(files);

if (key) {
  try {
    if (take(path.join(cache, key))) {
      say(`took the one already built from the same source (${key.slice(0, 12)})`);
      process.exit(0);
    }
  } catch (error) {
    say(`building, as the shared one could not be copied: ${error.message}`);
  }
}

// Only a real build waits for a place among this computer's heavy commands. Taking a finished core never does.
const heavy = path.join(krnl, 'tools', 'heavy.mjs');
const built = spawnSync(process.execPath, [heavy, 'cargo', ...BUILD, ...extra], { cwd: krnl, stdio: 'inherit' });
if (built.error) say(`the build did not start: ${built.error.message}`);
if (built.status !== 0) process.exit(built.status ?? 1);

if (key) {
  try {
    const unknown = missing(files);
    if (unknown.length)
      say(
        `not shared, as it was also built from ${unknown.join(', ')}. Add it to SOURCES in hub/scripts/test-core.mjs`,
      );
    // The source may have changed while it was building.
    else if (keyOf(sources()) === key) keep(cache, key);
  } catch (error) {
    // The build itself is good. Sharing it is only a saving.
    say(`not shared: ${error.message}`);
  }
}
