// deploy/vps/setup.sh on a fresh server, with Docker and curl stood in for: what it checks before it
// writes anything, the settings it writes once, and how it starts a new workspace (KRNL_INIT once, then
// without it). Run with `node --test tools/vps-setup.test.mjs` from krnl/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const krnl = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SETUP = path.join(krnl, 'deploy', 'vps', 'setup.sh');
const COMPOSE = path.join(krnl, 'deploy', 'vps', 'compose.yaml');
const GIB = 1024 * 1024;

// A Docker that answers like a fresh Ubuntu server's, short of what `STUB_*` takes away, and writes each
// call to the log. `compose up` with KRNL_INIT=1 makes the database, as the core would.
const DOCKER = `#!/usr/bin/env bash
printf 'docker %s KRNL_INIT=%s DOCKER_BUILDKIT=%s\\n' "$*" "\${KRNL_INIT-}" "\${DOCKER_BUILDKIT-}" >>"$STUB_LOG"
case "$1" in
  info) [ -z "\${STUB_NO_INFO-}" ]; exit ;;
  buildx) [ -z "\${STUB_NO_BUILDX-}" ]; exit ;;
  build) exit 0 ;;
  pull) [ -n "\${STUB_RELEASE-}" ]; exit ;;
  compose)
    [ "$2" = version ] && { [ -z "\${STUB_NO_COMPOSE-}" ]; exit; }
    dir=$3
    if [ "\${KRNL_INIT-}" = 1 ]; then : >"$dir/data/krnl.db"; fi
    exit 0 ;;
esac
exit 0
`;
const CURL = `#!/usr/bin/env bash
printf 'curl %s\\n' "$*" >>"$STUB_LOG"
[ -n "\${STUB_NOT_READY-}" ] && exit 7
printf '{"ok":true,"ready":true}'
`;

function server({ memGiB = 8, swapGiB = 0, env = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-vps-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), DOCKER, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'curl'), CURL, { mode: 0o755 });
  const meminfo = path.join(root, 'meminfo');
  fs.writeFileSync(
    meminfo,
    `MemTotal:       ${Math.round(memGiB * GIB)} kB\nMemFree:        1000 kB\nSwapTotal:      ${Math.round(swapGiB * GIB)} kB\n`,
  );
  const log = path.join(root, 'calls.log');
  fs.writeFileSync(log, '');
  const dir = path.join(root, 'srv');
  const run = (...args) => {
    const r = spawnSync('bash', [SETUP, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        STUB_LOG: log,
        KRNL_SETUP_MEMINFO: meminfo,
        KRNL_SETUP_HEALTH_TRIES: '3',
        KRNL_SETUP_HEALTH_WAIT: '0',
        ...env,
      },
    });
    return { ...r, calls: fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) };
  };
  return { root, dir, run, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const envFile = (dir) => fs.readFileSync(path.join(dir, 'krnl.env'), 'utf8');
const setting = (text, name) => text.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1];

test('without BuildKit it stops before writing anything, and says what to install', (t) => {
  const s = server({ env: { STUB_NO_BUILDX: '1' } });
  t.after(s.done);
  const r = s.run('--domain', 'krnl.example.com', '--dir', s.dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /BuildKit \(buildx\) is missing/);
  assert.match(r.stderr, /apt-get install -y docker-buildx/);
  assert.match(r.stderr, /Nothing was changed/);
  assert.equal(fs.existsSync(s.dir), false);
  assert.ok(!r.calls.some((c) => c.startsWith('docker build ')));
});

const VERSION = fs.readFileSync(new URL('../Cargo.toml', import.meta.url), 'utf8').match(/^version = "(.+)"$/m)[1];
const RELEASE = `ghcr.io/krnl-studio/krnl-os-server:${VERSION}`;
const built = (r) => r.calls.some((c) => c.startsWith('docker build '));

test('it runs the finished image of this release, so a small server compiles nothing', (t) => {
  const s = server({ memGiB: 1, env: { STUB_RELEASE: '1', STUB_NO_BUILDX: '1' } });
  t.after(s.done);
  const r = s.run('--domain', 'krnl.example.com', '--dir', s.dir);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.calls.some((c) => c.startsWith(`docker pull --quiet ${RELEASE} `)));
  assert.equal(built(r), false);
  assert.equal(setting(fs.readFileSync(path.join(s.dir, '.env'), 'utf8'), 'KRNL_IMAGE'), RELEASE);
});

test('a finished image it cannot fetch is said, and is no way round the memory check', (t) => {
  const small = server({ memGiB: 4 });
  t.after(small.done);
  const refused = small.run('--domain', 'krnl.example.com', '--dir', small.dir);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /krnl-os-server:\S+ could not be fetched\. Building the image needs about 5 GiB/);
  assert.equal(built(refused), false);

  const large = server({ memGiB: 16 });
  t.after(large.done);
  const r = large.run('--domain', 'krnl.example.com', '--dir', large.dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /could not be fetched/);
  assert.ok(built(r));
});

test('an update that cannot be fetched leaves a server on finished images as it was', (t) => {
  const s = server({ memGiB: 16 });
  t.after(s.done);
  fs.mkdirSync(s.dir);
  const before = 'KRNL_IMAGE=ghcr.io/krnl-studio/krnl-os-server:0.0.1\nKRNL_DOMAIN=krnl.example.com\n';
  fs.writeFileSync(path.join(s.dir, '.env'), before);
  const r = s.run('--domain', 'krnl.example.com', '--dir', s.dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not be fetched\. Nothing was changed/);
  assert.equal(built(r), false);
  assert.equal(fs.readFileSync(path.join(s.dir, '.env'), 'utf8'), before);
});

test('--build compiles this checkout, and later runs keep to that', (t) => {
  const s = server({ env: { STUB_RELEASE: '1' } });
  t.after(s.done);
  for (const extra of [['--build'], []]) {
    const r = s.run('--domain', 'krnl.example.com', '--dir', s.dir, ...extra);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(built(r));
    assert.ok(!r.calls.some((c) => c.startsWith('docker pull ')));
  }
  const both = s.run('--domain', 'krnl.example.com', '--dir', s.dir, '--build', '--image', 'example:1');
  assert.match(both.stderr, /--build and --image cannot be used together/);
});

test('an image from elsewhere needs neither BuildKit nor the memory to build', (t) => {
  const s = server({ memGiB: 1, env: { STUB_NO_BUILDX: '1' } });
  t.after(s.done);
  const r = s.run('--domain', 'krnl.example.com', '--dir', s.dir, '--image', 'ghcr.io/example/krnl-serve:1');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.calls.some((c) => c.startsWith('docker build ') || c.startsWith('docker buildx ')));
  assert.match(fs.readFileSync(path.join(s.dir, '.env'), 'utf8'), /^KRNL_IMAGE=ghcr\.io\/example\/krnl-serve:1$/m);
});

test('a server too small to build is told before the build, not killed part way through it', (t) => {
  const s = server({ memGiB: 1.9, swapGiB: 0 });
  t.after(s.done);
  const r = s.run('--domain', 'krnl.example.com', '--dir', s.dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /needs about 5 GiB of memory and swap together, and this server has 1\.9 GiB/);
  assert.match(r.stderr, /mkswap/);
  assert.equal(fs.existsSync(s.dir), false);

  // Swap counts, and so does saying to try anyway.
  const swapped = server({ memGiB: 2, swapGiB: 4 });
  t.after(swapped.done);
  assert.equal(swapped.run('--domain', 'krnl.example.com', '--dir', swapped.dir).status, 0);
  const forced = server({ memGiB: 1 });
  t.after(forced.done);
  assert.equal(forced.run('--domain', 'krnl.example.com', '--dir', forced.dir, '--skip-memory-check').status, 0);
});

test('every missing piece is named in one go', (t) => {
  const s = server({ memGiB: 1, env: { STUB_NO_BUILDX: '1', STUB_NO_COMPOSE: '1' } });
  t.after(s.done);
  const r = s.run('--domain', 'krnl.example.com', '--dir', s.dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Compose v2 is missing/);
  assert.match(r.stderr, /BuildKit/);
  assert.match(r.stderr, /5 GiB/);
});

test('the script on its own, without the repository, says so instead of just ending', (t) => {
  const s = server();
  t.after(s.done);
  const alone = path.join(s.root, 'a/b/c');
  fs.mkdirSync(alone, { recursive: true });
  fs.copyFileSync(SETUP, path.join(alone, 'setup.sh'));
  const r = spawnSync('bash', [path.join(alone, 'setup.sh'), '--domain', 'krnl.example.com', '--dir', s.dir], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${path.join(s.root, 'bin')}:${process.env.PATH}`, STUB_LOG: path.join(s.root, 'calls.log') },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /is not a KRNL OS checkout/);
});

test('Docker it cannot reach is a problem, not a crash later on', (t) => {
  const s = server({ env: { STUB_NO_INFO: '1' } });
  t.after(s.done);
  const r = s.run('--domain', 'krnl.example.com', '--dir', s.dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cannot reach it/);
});

test('a domain is a lowercase name, not an address', (t) => {
  const s = server();
  t.after(s.done);
  for (const bad of ['https://krnl.example.com', 'Krnl.Example.com', 'krnl', 'krnl.example.com:8443', '']) {
    const r = s.run('--domain', bad, '--dir', s.dir);
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /--domain/, bad);
  }
  assert.equal(fs.existsSync(s.dir), false);
});

test('a new workspace starts once with KRNL_INIT, then again without it', (t) => {
  const s = server();
  t.after(s.done);
  const r = s.run('--domain', 'krnl.example.com', '--dir', s.dir);
  assert.equal(r.status, 0, r.stderr);
  const ups = r.calls.filter((c) => / up -d /.test(c));
  assert.deepEqual(
    ups.map((c) => [c.match(/ up -d (\w+)/)[1], c.match(/KRNL_INIT=(\S*)/)[1]]),
    [
      ['krnl', '1'],
      ['krnl', ''],
      ['caddy', ''],
    ],
  );
  assert.ok(r.calls.find((c) => c.startsWith('docker build '))?.includes('DOCKER_BUILDKIT=1'));
  assert.match(r.stdout, /https:\/\/krnl\.example\.com\/auth\/sign-in/);
});

test('settings and secrets are written once, private, and never printed', (t) => {
  const s = server();
  t.after(s.done);
  const first = s.run('--domain', 'krnl.example.com', '--dir', s.dir, '--name', 'Rohan');
  assert.equal(first.status, 0, first.stderr);
  const text = envFile(s.dir);
  assert.equal(fs.statSync(path.join(s.dir, 'krnl.env')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(s.dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(s.dir, 'data')).mode & 0o777, 0o700);
  const key = setting(text, 'KRNL_DB_KEY_HEX');
  const admin = setting(text, 'KRNL_ADMIN_TOKEN');
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.match(admin, /^[0-9a-f]{64}$/);
  assert.equal(setting(text, 'KRNL_PUBLIC_ORIGIN'), 'https://krnl.example.com');
  assert.equal(setting(text, 'KRNL_ALLOWED_HOSTS'), 'krnl.example.com');
  // Single quotes: Compose's env_file keeps the JSON as it is.
  const tokens = JSON.parse(setting(text, 'KRNL_AUTH_TOKENS').replace(/^'|'$/g, ''));
  assert.equal(tokens.length, 1);
  assert.match(tokens[0].token, /^[0-9a-f]{64}$/);
  assert.deepEqual({ ...tokens[0], token: '' }, { token: '', id: 'owner', name: 'Rohan', admin: true });
  assert.equal(new Set([key, admin, tokens[0].token]).size, 3);
  for (const secret of [key, admin, tokens[0].token]) {
    assert.ok(!first.stdout.includes(secret) && !first.stderr.includes(secret));
  }

  // A second run keeps them, and starts the workspace it has without KRNL_INIT.
  fs.writeFileSync(s.root + '/calls.log', '');
  const again = s.run('--domain', 'krnl.example.com', '--dir', s.dir);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(envFile(s.dir), text);
  assert.match(again.stdout, /Keeping the key and tokens/);
  assert.ok(again.calls.filter((c) => / up -d krnl/.test(c)).every((c) => c.includes('KRNL_INIT= ')));

  // Another domain on the same directory is refused rather than half moved.
  const moved = s.run('--domain', 'other.example.com', '--dir', s.dir);
  assert.equal(moved.status, 1);
  assert.match(moved.stderr, /is for krnl\.example\.com, not other\.example\.com/);
  assert.equal(envFile(s.dir), text);
});

test('a workspace that never answers ready stops the setup with its log', (t) => {
  const s = server({ env: { STUB_NOT_READY: '1' } });
  t.after(s.done);
  const r = s.run('--domain', 'krnl.example.com', '--dir', s.dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /did not answer as ready/);
  assert.ok(r.calls.some((c) => / logs --tail 40 krnl/.test(c)));
  // It stopped after the first start: KRNL_INIT is never left as the running setting by a later step.
  assert.equal(r.calls.filter((c) => / up -d /.test(c)).length, 1);
});

test('--no-caddy leaves TLS to the proxy the server has', (t) => {
  const s = server();
  t.after(s.done);
  const r = s.run('--domain', 'krnl.example.com', '--dir', s.dir, '--no-caddy');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.calls.some((c) => c.includes('caddy')));
});

test('a proxy port belongs in public links only, including on later runs', (t) => {
  const s = server();
  t.after(s.done);
  const args = ['--domain', 'krnl.example.com', '--dir', s.dir, '--no-caddy'];
  const first = s.run(...args, '--port', '8443');
  assert.equal(first.status, 0, first.stderr);
  const text = envFile(s.dir);
  const origin = 'https://krnl.example.com:8443';
  assert.equal(setting(text, 'KRNL_PUBLIC_ORIGIN'), origin);
  assert.equal(setting(text, 'KRNL_ALLOWED_HOSTS'), 'krnl.example.com');
  assert.ok(text.includes(origin + '/auth/sign-in'));
  assert.ok(first.calls.some((c) => c.includes('http://127.0.0.1:8080/healthz')));
  for (const result of [first, s.run(...args), s.run(...args, '--port', '8443')]) {
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(origin + '/auth/sign-in'));
    assert.ok(result.stdout.includes('VPS, ' + origin + ','));
  }
  const moved = s.run(...args, '--port', '9443');
  assert.equal(moved.status, 1);
  assert.match(moved.stderr, /KRNL_PUBLIC_ORIGIN/);
  assert.ok(envFile(s.dir) === text);
});

test('an update prints the proxy port an owner added to krnl.env', (t) => {
  const s = server();
  t.after(s.done);
  const args = ['--domain', 'krnl.example.com', '--dir', s.dir, '--no-caddy'];
  assert.equal(s.run(...args).status, 0);
  const text = envFile(s.dir).replace(/^(KRNL_PUBLIC_ORIGIN=.*)$/m, '$1:8443');
  fs.writeFileSync(path.join(s.dir, 'krnl.env'), text);
  const update = s.run(...args);
  assert.equal(update.status, 0, update.stderr);
  assert.ok(update.stdout.includes('https://krnl.example.com:8443/auth/sign-in'));
  assert.ok(envFile(s.dir) === text);

  // A matching allowlist alone cannot establish which address to show.
  for (const bad of ['https://other.example.com:8443', 'https://krnl.example.com:8443/path']) {
    fs.writeFileSync(path.join(s.dir, 'krnl.env'), text.replace(/^(KRNL_PUBLIC_ORIGIN=).*$/m, '$1' + bad));
    const mismatch = s.run(...args);
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /KRNL_PUBLIC_ORIGIN/);
  }
});

test('a proxy port needs --no-caddy and a valid port number', (t) => {
  const s = server();
  t.after(s.done);
  const args = ['--domain', 'krnl.example.com', '--dir', s.dir];
  assert.match(s.run(...args, '--port', '8443').stderr, /--no-caddy/);
  for (const port of ['', '0', '-1', '1e3', '08080', '65536', '8443/path']) {
    const r = s.run(...args, '--no-caddy', '--port', port);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--port/);
  }
  assert.equal(fs.existsSync(s.dir), false);
  assert.equal(s.run(...args, '--no-caddy', '--port', '443').status, 0);
  assert.equal(setting(envFile(s.dir), 'KRNL_PUBLIC_ORIGIN'), 'https://krnl.example.com');
});

test('compose.yaml keeps the core on loopback behind Caddy, and gives it time to stop', () => {
  const text = fs.readFileSync(COMPOSE, 'utf8');
  const core = text.slice(text.indexOf('  krnl:'), text.indexOf('  caddy:'));
  assert.match(core, /network_mode: host/);
  assert.match(core, /KRNL_LISTEN: 127\.0\.0\.1:8080/);
  assert.match(core, /KRNL_TRUST_PROXY: "1"/);
  assert.match(core, /KRNL_INIT: \$\{KRNL_INIT:-\}/);
  assert.match(core, /- \.\/data:\/data/);
  // The image stops within KRNL_SHUTDOWN_GRACE_SECS, then folds the WAL in: Compose must wait longer.
  const dockerfile = fs.readFileSync(path.join(krnl, 'Dockerfile.serve'), 'utf8');
  const grace = Number(dockerfile.match(/KRNL_SHUTDOWN_GRACE_SECS=(\d+)/)[1]);
  const stop = Number(core.match(/stop_grace_period: (\d+)s/)[1]);
  assert.ok(stop >= grace + 15, `stop_grace_period ${stop}s against a ${grace}s grace`);
  assert.match(fs.readFileSync(path.join(krnl, 'deploy', 'vps', 'Caddyfile'), 'utf8'), /reverse_proxy 127\.0\.0\.1:8080/);
});

test('the image runs the core on jemalloc, and its build stops when the library does not load', () => {
  const dockerfile = fs.readFileSync(path.join(krnl, 'Dockerfile.serve'), 'utf8');
  const serve = dockerfile.slice(dockerfile.indexOf(' AS serve\n'));
  assert.match(serve, /apt-get install [^\n]* libjemalloc2 /);
  // By name, not by path: the folder differs between x64 and arm64.
  assert.match(serve, /^ENV LD_PRELOAD=libjemalloc\.so\.2 /m);
  // Two arenas, as limit_heaps holds glibc to two, and a second to give memory back.
  assert.match(serve, /MALLOC_CONF=narenas:2,dirty_decay_ms:1000,muzzy_decay_ms:0$/m);
  assert.match(serve, /^RUN MALLOC_CONF="\$MALLOC_CONF,abort_conf:true" grep -q libjemalloc \/proc\/self\/maps$/m);
});
