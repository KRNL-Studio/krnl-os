import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// scripts/test-core.mjs with a cargo and a rustc stood in for. A shared core made from other source would test
// old code and pass, so most of these are about when it must build.
const SCRIPT = fileURLToPath(new URL('../scripts/test-core.mjs', import.meta.url));
const HEAVY = fileURLToPath(new URL('../../krnl/tools/heavy.mjs', import.meta.url));
const CONFIRM = 'hub/src/pages/localProfileConfirm.txt';

// Builds a "core" that says what it was made from, and lists what it read, as cargo does.
const CARGO = `#!/bin/sh
echo "$*" >> "$CALLS"
echo "$KRNL_HEAVY_HELD" > "$CALLS.place"
[ -z "$BREAK" ] || exit 101
mkdir -p target/debug/examples
{ echo '#!/bin/sh'; echo "# $(cat crates/krnl-api/src/lib.rs)"; echo 'exit 0'; } > target/debug/krnl-serve.new
chmod +x target/debug/krnl-serve.new && mv target/debug/krnl-serve.new target/debug/krnl-serve
echo "$(cat crates/krnl-api/src/lib.rs)" > target/debug/examples/hub-tests
[ -z "$EDIT" ] || echo "$EDIT" > crates/krnl-api/src/lib.rs
for program in krnl-serve examples/hub-tests; do
  echo "$PWD/target/debug/$program: $PWD/crates/krnl-api/src/lib.rs $PWD/crates/krnl-api/src/../../../../${CONFIRM} $ALSO" > "target/debug/$program.d"
done
`;

let base: string;
const env = () => {
  // npm test holds a place of its own, which would keep the build here from asking for one.
  const { CI: _ci, CARGO_TARGET_DIR: _target, KRNL_HEAVY_HELD: _held, ...rest } = process.env;
  return {
    ...rest,
    PATH: `${base}/bin:${process.env.PATH}`,
    CALLS: `${base}/calls`,
    CARGO_HOME: `${base}/cargo`,
    XDG_CACHE_HOME: `${base}/cache`,
    KRNL_TEST_CORE_CACHE: '',
  };
};
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
const write = (dir: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};

function checkout(name: string) {
  const dir = path.join(base, name);
  write(dir, 'krnl/Cargo.toml', '[workspace]\n');
  write(dir, 'krnl/.gitignore', 'target\n');
  write(dir, 'krnl/crates/krnl-api/src/lib.rs', 'one\n');
  write(dir, 'krnl/crates/krnl-desktop/src/lib.rs', 'desktop\n');
  write(dir, 'krnl/crates/krnl-desktop/Cargo.toml', 'desktop\n');
  write(dir, 'krnl/tools/seed.mjs', 'seed\n');
  write(dir, CONFIRM, 'Delete it\n');
  mkdirSync(path.join(dir, 'hub/scripts'));
  copyFileSync(SCRIPT, path.join(dir, 'hub/scripts/test-core.mjs'));
  copyFileSync(HEAVY, path.join(dir, 'krnl/tools/heavy.mjs'));
  git(dir, 'init', '-q');
  git(dir, 'add', '.');
  return dir;
}

/** Run it. Answers whether cargo built, and what the core in place was made from. */
function build(dir: string, more: Record<string, string> = {}, ...args: string[]) {
  const calls = () => (existsSync(`${base}/calls`) ? readFileSync(`${base}/calls`, 'utf8').split('\n').length : 0);
  const before = calls();
  const r = spawnSync(process.execPath, [path.join(dir, 'hub/scripts/test-core.mjs'), ...args], {
    encoding: 'utf8',
    env: { ...env(), ...more },
  });
  const debug = path.join(dir, 'krnl/target/debug');
  const madeFrom = existsSync(`${debug}/krnl-serve`)
    ? readFileSync(`${debug}/krnl-serve`, 'utf8').split('\n')[1].slice(2)
    : null;
  return { status: r.status, said: r.stderr, built: calls() !== before, madeFrom };
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'krnl-test-core-')));
  write(base, 'bin/cargo', CARGO);
  write(base, 'bin/rustc', '#!/bin/sh\necho "rustc ${RUSTC_IS:-1.93.1}"\n');
  for (const name of ['cargo', 'rustc']) chmodSync(`${base}/bin/${name}`, 0o755);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('build:test-core', () => {
  it('builds once for two checkouts of the same source', () => {
    const [a, b] = [checkout('a'), checkout('b')];
    expect(build(a)).toMatchObject({ status: 0, built: true, madeFrom: 'one' });
    expect(readFileSync(`${base}/calls`, 'utf8')).toBe(
      'build --locked -p krnl-api --features test-identities --bin krnl-serve --example hub-tests\n',
    );
    expect(build(b)).toMatchObject({ status: 0, built: false, madeFrom: 'one' });
    expect(readFileSync(path.join(b, 'krnl/target/debug/examples/hub-tests'), 'utf8')).toBe('one\n');
  });

  it('takes a place among the heavy commands to build, but not to take a core', () => {
    const [a, b] = [checkout('a'), checkout('b')];
    expect(build(a)).toMatchObject({ status: 0, built: true });
    expect(readFileSync(`${base}/calls.place`, 'utf8')).toBe('1\n');
    rmSync(`${base}/cache/krnl-heavy`, { recursive: true });
    expect(build(b)).toMatchObject({ status: 0, built: false });
    expect(existsSync(`${base}/cache/krnl-heavy`)).toBe(false);
  });

  it.each<[string, (dir: string) => Record<string, string> | void]>([
    ['a saved change', (dir) => write(dir, 'krnl/crates/krnl-api/src/lib.rs', 'two\n')],
    ['a new file git does not know', (dir) => write(dir, 'krnl/crates/krnl-api/src/new.rs', 'new\n')],
    ['a removed file', (dir) => rmSync(path.join(dir, 'krnl/crates/krnl-desktop/Cargo.toml'))],
    ['the text it compiles in from the hub', (dir) => write(dir, CONFIRM, 'Remove it\n')],
    ['the blocks an app is made of', (dir) => write(dir, 'hub/shared/uiBlocks.json', '{}\n')],
    ['the drawings an app may have', (dir) => write(dir, 'hub/shared/uiDrawings.json', '{}\n')],
    ["cargo's own settings", () => write(base, 'cargo/config.toml', '[build]\nrustflags = ["-Cdebuginfo=0"]\n')],
    ['settings in a folder above', () => write(base, '.cargo/config.toml', '[profile.dev]\nopt-level = 1\n')],
    ['a build setting', () => ({ RUSTFLAGS: '-Cdebuginfo=0' })],
    ['another toolchain', () => ({ RUSTC_IS: '1.94.0' })],
    ['CI', () => ({ CI: 'true' })],
    ['sharing turned off', () => ({ KRNL_TEST_CORE_CACHE: 'off' })],
    ['another target folder', () => ({ CARGO_TARGET_DIR: `${base}/elsewhere` })],
  ])('builds again for %s', (_, change) => {
    const [a, b] = [checkout('a'), checkout('b')];
    build(a);
    const { built, status } = build(b, change(b) ?? {});
    expect({ built, status }).toEqual({ built: true, status: 0 });
  });

  it('does not build again for a part the core does not compile, or for what only changes the output', () => {
    const [a, b] = [checkout('a'), checkout('b')];
    build(a);
    write(b, 'krnl/crates/krnl-desktop/src/lib.rs', 'changed\n');
    write(b, 'krnl/tools/seed.mjs', 'changed\n');
    expect(build(b, { RUST_BACKTRACE: '1' })).toMatchObject({ status: 0, built: false });
  });

  it('puts back the right core when the source goes back', () => {
    const dir = checkout('a');
    build(dir);
    write(dir, 'krnl/crates/krnl-api/src/lib.rs', 'two\n');
    expect(build(dir)).toMatchObject({ built: true, madeFrom: 'two' });
    write(dir, 'krnl/crates/krnl-api/src/lib.rs', 'one\n');
    expect(build(dir)).toMatchObject({ built: false, madeFrom: 'one' });
  });

  it('does not share a core built from a file its key leaves out', () => {
    const [a, b] = [checkout('a'), checkout('b')];
    for (const file of ['krnl/crates/krnl-desktop/src/lib.rs', 'hub/shared/api.ts']) {
      const { status, said } = build(a, { ALSO: path.join(a, file) });
      expect(status).toBe(0);
      expect(said).toContain(`not shared, as it was also built from ${file}`);
    }
    expect(build(b).built).toBe(true);
  });

  it('does not share a core whose source changed while it was building', () => {
    const [a, b] = [checkout('a'), checkout('b')];
    build(a, { EDIT: 'two' });
    expect(build(b).built).toBe(true);
  });

  it('builds when the shared core no longer starts', () => {
    const [a, b] = [checkout('a'), checkout('b')];
    build(a);
    const cache = `${base}/cache/krnl-test-core`;
    writeFileSync(path.join(cache, readdirSync(cache)[0], 'krnl-serve'), '#!/bin/sh\nexit 1\n');
    expect(build(b)).toMatchObject({ status: 0, built: true, madeFrom: 'one' });
    expect(build(checkout('c')).built).toBe(false);
  });

  it("passes on cargo's failure and keeps nothing", () => {
    const [a, b] = [checkout('a'), checkout('b')];
    expect(build(a, { BREAK: '1' }).status).toBe(101);
    expect(build(b).built).toBe(true);
  });

  it('passes more arguments to cargo, and does not share that build', () => {
    const [a, b] = [checkout('a'), checkout('b')];
    build(a, {}, '--release');
    expect(readFileSync(`${base}/calls`, 'utf8')).toMatch(/ --release\n$/);
    expect(build(b).built).toBe(true);
  });

  it('keeps the six cores used last, and leaves other files alone', () => {
    const dir = checkout('a');
    write(base, 'cache/krnl-test-core/notes.txt', 'mine');
    const make = (text: string) => {
      write(dir, 'krnl/crates/krnl-api/src/lib.rs', `${text}\n`);
      return build(dir).built;
    };
    for (let i = 0; i < 6; i++) expect(make(`v${i}`)).toBe(true);
    expect(make('v0')).toBe(false);
    expect(make('v6')).toBe(true);
    expect(readdirSync(`${base}/cache/krnl-test-core`)).toHaveLength(7);
    expect(make('v0')).toBe(false);
    expect(make('v1')).toBe(true);
    expect(readFileSync(`${base}/cache/krnl-test-core/notes.txt`, 'utf8')).toBe('mine');
  });
});
