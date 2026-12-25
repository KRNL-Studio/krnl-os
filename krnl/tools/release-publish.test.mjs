import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const script = fileURLToPath(new URL('./release-publish.sh', import.meta.url));
const manifest = (version) => JSON.stringify({ version, pub_date: '2026-11-21T00:00:00Z' });
const old = manifest('1.0.0');
const next = manifest('1.1.0');
const installers = ['universal.dmg', 'amd64.deb', 'amd64.AppImage'];
const sha256 = (body) => 'sha256:' + createHash('sha256').update(body).digest('hex');

const gh = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const file = process.env.KRNL_TEST_RELEASE_STATE;
const state = JSON.parse(fs.readFileSync(file));
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const [command, method, verb, endpoint, flag, value] = args;
const id = Number(endpoint?.split('/').at(-1));
const reply = (value) => console.log(JSON.stringify(value));
const fault = process.env.KRNL_TEST_RELEASE_FAULT;
const kill = () => { process.kill(process.ppid, 'SIGKILL'); process.exit(); };
if (command === 'api' && method === '--paginate') console.log(state.tag);
else if (command === 'api' && method === '-H') {
  const id = Number(args.at(-1).split('/').at(-1));
  process.stdout.write([...state.legacy, ...state.published].find((asset) => asset.id === id).body);
} else if (command === 'api' && method === '-X' && verb === 'PUT') {
  const put = JSON.parse(fs.readFileSync(value, 'utf8'));
  if (put.sha !== state.channel.sha) process.exit(1);
  if (fault === 'stopped-before-switch') kill();
  if (fault === 'rejected-switch') process.exit(1);
  state.channel = { sha: 'next', body: Buffer.from(put.content, 'base64').toString() };
  save();
  if (fault === 'stopped-after-switch') kill();
  if (fault === 'lost-reply') process.exit(1);
  reply({ content: { sha: state.channel.sha } });
} else if (command === 'api' && method.includes('/contents/updates/')) {
  reply({ sha: state.channel.sha, content: Buffer.from(state.channel.body).toString('base64') });
} else if (command === 'api' && method === '-X' && verb === 'DELETE') {
  state.legacy = state.legacy.filter((asset) => asset.id !== id);
  save();
} else if (command === 'api' && method === '-X' && verb === 'PATCH' && flag === '-f') {
  const name = value.slice('name='.length);
  const asset = state.legacy.find((asset) => asset.id === id);
  if (!asset || state.legacy.some((other) => other.id !== id && other.name === name)) process.exit(1);
  asset.name = name;
  save();
  if (fault === 'stopped-before-switch' && name.endsWith('.prev')) kill();
  reply(asset);
} else if (command === 'api' && method.endsWith('/tags/updates')) reply({ assets: state.legacy });
else if (command === 'api' && method.endsWith('/tags/' + state.tag)) reply({ assets: state.published });
else if (command === 'release' && method === 'upload' && verb === 'updates') {
  const name = require('node:path').basename(endpoint);
  state.legacy.push({ id: 3, name, body: fs.readFileSync(endpoint, 'utf8') });
  save();
} else {
  console.error('Unexpected fixture command', args);
  process.exit(1);
}
`;

const curl = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== '-q') process.exit(2);
const url = args.at(-1);
const output = args[3];
const state = JSON.parse(fs.readFileSync(process.env.KRNL_TEST_RELEASE_STATE));
const name = url.split('/').at(-1);
const fault = process.env.KRNL_TEST_RELEASE_FAULT;
if (url === 'https://api.github.com/repos/fixture/releases/releases/latest') {
  console.log(JSON.stringify({ tag_name: fault === 'wrong-latest' ? 'app-v1.0.0' : state.tag }));
} else if (url.startsWith('https://raw.githubusercontent.com/') && url.endsWith('/refs/heads/main/updates/' + state.name)) {
  fs.writeFileSync(output, state.channel.body);
} else {
  const assets = url.includes('/releases/download/updates/') ? state.legacy : state.published;
  const asset = assets.find((asset) => asset.name === name);
  if (!asset) process.exit(22);
  const wrongAlias = url.includes('/releases/latest/download/') && fault === name;
  if (fault === 'together') {
    // Every file of the tag, or every latest link, is asked for before any of them arrives.
    const [folder, wanted] = url.includes('/latest/') ? ['latest', 3] : ['tag', state.published.length];
    const asked = process.env.KRNL_TEST_RELEASE_STATE + '.' + folder;
    fs.mkdirSync(asked, { recursive: true });
    fs.writeFileSync(asked + '/' + name, '');
    while (fs.readdirSync(asked).length < wanted) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  const wrong = wrongAlias || fault === 'wrong ' + name;
  fs.writeFileSync(output, wrong ? 'older installer' : asset.body);
}
`;

function fixture(t, product, { windows = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'krnl-release-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const name = `${product}.json`;
  const tag = `${product}-v1.1.0`;
  const bin = join(dir, 'bin');
  const dist = join(dir, 'dist');
  mkdirSync(bin);
  mkdirSync(dist);
  const notes = join(dir, 'notes.md');
  const state = join(dir, 'state.json');
  writeFileSync(notes, 'Release notes');
  writeFileSync(join(dist, name), next);
  writeFileSync(join(bin, 'gh'), gh, { mode: 0o755 });
  writeFileSync(join(bin, 'curl'), curl, { mode: 0o755 });
  writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'seq'), '#!/bin/sh\necho 1\n', { mode: 0o755 });
  const published = [{ id: 2, name, body: next }];
  if (product === 'app') {
    for (const suffix of windows ? [...installers, 'x64-setup.exe'] : installers) {
      const body = `installer ${suffix}`;
      for (const name of [`krnl-os_1.1.0_${suffix}`, `krnl-os_${suffix}`]) {
        writeFileSync(join(dist, name), body);
        published.push({ id: published.length + 2, name, body, digest: sha256(body) });
      }
    }
  }
  writeFileSync(state, JSON.stringify({
    name, tag, published, channel: { sha: 'old', body: old },
    legacy: [{ id: 1, name, body: old }],
  }));
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: dir, GH_TOKEN: 'fixture',
    RELEASES_REPO: 'fixture/releases', KRNL_TEST_RELEASE_STATE: state,
  };
  const client = (legacy = false) => {
    const configured = product === 'app'
      ? JSON.parse(readFileSync(new URL('../crates/krnl-desktop/tauri.conf.json', import.meta.url), 'utf8')).plugins.updater.endpoints[0]
      : readFileSync(new URL('../crates/krnld/src/update.rs', import.meta.url), 'utf8').match(/MANIFEST_URL: &str =\s*"([^"]+)"/)[1];
    const url = legacy ? `https://github.com/fixture/releases/releases/download/updates/${name}` :
      configured.replace('KRNL-Studio/krnl-os-releases', 'fixture/releases');
    const output = join(dir, 'client.json');
    const response = spawnSync(join(bin, 'curl'), ['-q', '-fsL', '-o', output, url], { env });
    assert.equal(response.status, 0, `${url} must still answer`);
    return readFileSync(output, 'utf8');
  };
  return {
    client,
    run: (fault = '') => spawnSync('bash', [script, tag, 'Update', notes, dist], {
      timeout: 30_000,
      encoding: 'utf8',
      env: { ...env, KRNL_TEST_RELEASE_FAULT: fault },
    }),
  };
}

for (const product of ['app', 'krnld']) {
  test(`${product}: killing the publisher before the switch leaves both client URLs available`, (t) => {
    const mock = fixture(t, product);
    const stopped = mock.run('stopped-before-switch');
    assert.equal(stopped.signal, 'SIGKILL', stopped.stderr);
    assert.equal(mock.client(), old);
    assert.equal(mock.client(true), old);
    const rerun = mock.run();
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.equal(mock.client(), next);
    assert.equal(mock.client(true), old);
  });

  test(`${product}: killing the publisher after the switch leaves the new manifest available`, (t) => {
    const mock = fixture(t, product);
    const stopped = mock.run('stopped-after-switch');
    assert.equal(stopped.signal, 'SIGKILL', stopped.stderr);
    assert.equal(mock.client(), next);
    assert.equal(mock.client(true), old);
  });
}

test('a rejected switch leaves the old manifest live and a lost reply is read back as success', (t) => {
  const mock = fixture(t, 'app');
  const failed = mock.run('rejected-switch');
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(mock.client(), old);
  const published = mock.run('lost-reply');
  assert.equal(published.status, 0, published.stderr);
  assert.equal(mock.client(), next);
});

test('a retry with the wrong public latest tag leaves the old feed live', (t) => {
  const mock = fixture(t, 'app');
  const failed = mock.run('wrong-latest');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /public latest release is app-v1\.0\.0, expected app-v1\.1\.0/);
  assert.equal(mock.client(), old);
});

for (const suffix of [...installers, 'x64-setup.exe']) {
  test(`a retry with stale latest ${suffix} bytes leaves the old feed live`, (t) => {
    const mock = fixture(t, 'app', { windows: suffix === 'x64-setup.exe' });
    const alias = `krnl-os_${suffix}`;
    const failed = mock.run(alias);
    assert.equal(failed.status, 1);
    assert.ok(failed.stderr.includes(`/releases/latest/download/${alias} did not download as published`));
    assert.equal(mock.client(), old);
  });
}

for (const name of ['app.json', ...installers.flatMap((suffix) => [`krnl-os_1.1.0_${suffix}`, `krnl-os_${suffix}`])]) {
  test(`one wrong public file, ${name}, stops the release however the others go`, (t) => {
    const mock = fixture(t, 'app');
    const failed = mock.run(`wrong ${name}`);
    assert.equal(failed.status, 1, failed.stdout);
    assert.ok(failed.stderr.includes(`/releases/download/app-v1.1.0/${name} did not download as published`), failed.stderr);
    assert.ok(!failed.stdout.includes('every file of'), failed.stdout);
    assert.equal(mock.client(), old);
  });
}

test('the public files are downloaded side by side', (t) => {
  const mock = fixture(t, 'app');
  const published = mock.run('together');
  assert.equal(published.status, 0, `${published.signal} ${published.stderr}`);
  assert.equal(mock.client(), next);
});

test('a release without Windows publishes, and so does one with it', (t) => {
  for (const windows of [false, true]) {
    const mock = fixture(t, 'app', { windows });
    const published = mock.run();
    assert.equal(published.status, 0, published.stderr);
    assert.equal(published.stdout.includes('x64-setup.exe)'), windows, published.stdout);
    assert.equal(mock.client(), next);
  }
});
