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

const gh = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const file = process.env.KRNL_TEST_RELEASE_STATE;
const state = JSON.parse(fs.readFileSync(file));
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const [command, method, verb, endpoint, flag, value] = args;
const id = Number(endpoint?.split('/').at(-1));
const updates = state.updates;
const reply = (value) => console.log(JSON.stringify(value));
if (command === 'api' && method === '--paginate') console.log('app-v1.1.0');
else if (command === 'api' && method === '-H') {
  const id = Number(args.at(-1).split('/').at(-1));
  process.stdout.write([...updates, ...state.published].find((asset) => asset.id === id).body);
} else if (command === 'api' && method === '-X' && verb === 'DELETE') {
  state.updates = updates.filter((asset) => asset.id !== id);
  save();
} else if (command === 'api' && method === '-X' && verb === 'PATCH' && flag === '-f') {
  const name = value.slice('name='.length);
  const asset = updates.find((asset) => asset.id === id);
  if (!asset || updates.some((other) => other.id !== id && other.name === name)) process.exit(1);
  const fault = process.env.KRNL_TEST_RELEASE_FAULT;
  if (fault === 'reject' && asset.name.endsWith('.next')) process.exit(1);
  if (fault === 'stopped-after-aside' && name.endsWith('.prev')) {
    asset.name = name;
    save();
    process.kill(process.ppid, 'SIGKILL');
    process.exit();
  }
  if (asset.name.endsWith('.prev') && !name.endsWith('.prev')) state.restores++;
  const lostReply = fault === 'lost-reply' && asset.name.endsWith('.next');
  asset.name = name;
  save();
  if (lostReply) process.exit(1);
  reply(asset);
} else if (command === 'api' && method.endsWith('/tags/updates')) reply({ assets: updates });
else if (command === 'api' && method.endsWith('/tags/app-v1.1.0')) reply({ assets: state.published });
else if (command === 'release' && method === 'upload' && verb === 'updates') {
  const name = require('node:path').basename(endpoint);
  updates.push({ id: state.nextId++, name, body: fs.readFileSync(endpoint, 'utf8') });
  save();
} else {
  console.error('Unexpected fixture command', args);
  process.exit(1);
}
`;

const curl = `#!/usr/bin/env node
const fs = require('node:fs');
const [, , , , output, url] = process.argv;
const state = JSON.parse(fs.readFileSync(process.env.KRNL_TEST_RELEASE_STATE));
const assets = url.includes('/updates/') ? state.updates : state.published;
const asset = assets.find((asset) => asset.name === url.split('/').at(-1));
if (!asset) process.exit(22);
fs.writeFileSync(output, asset.body);
`;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'krnl-release-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  const dist = join(dir, 'dist');
  mkdirSync(bin);
  mkdirSync(dist);
  const notes = join(dir, 'notes.md');
  const state = join(dir, 'state.json');
  writeFileSync(notes, 'Release notes');
  writeFileSync(join(dist, 'app.json'), next);
  writeFileSync(join(bin, 'gh'), gh, { mode: 0o755 });
  writeFileSync(join(bin, 'curl'), curl, { mode: 0o755 });
  writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(state, JSON.stringify({
    updates: [{ id: 1, name: 'app.json', body: old }],
    published: [{ id: 2, name: 'app.json', body: next }],
    nextId: 3, restores: 0,
  }));
  return {
    read: () => JSON.parse(readFileSync(state)),
    run: (fault = '') => spawnSync('bash', [script, 'app-v1.1.0', 'Update', notes, dist], {
      timeout: 20_000,
      encoding: 'utf8',
      env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: dir, GH_TOKEN: 'fixture',
        RELEASES_REPO: 'fixture/releases', KRNL_TEST_RELEASE_STATE: state, KRNL_TEST_RELEASE_FAULT: fault,
      },
    }),
  };
}

test('rerunning a publish restores the aside manifest after the publisher was killed', (t) => {
  const mock = fixture(t);
  const stopped = mock.run('stopped-after-aside');
  assert.equal(stopped.signal, 'SIGKILL', stopped.stderr);
  assert.deepEqual(mock.read().updates.map(({ name }) => name).sort(), ['app.json.next', 'app.json.prev']);
  assert.equal(mock.read().updates.find(({ id }) => id === 1).body, old);
  const rerun = mock.run();
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(mock.read().restores, 1);
  assert.deepEqual(mock.read().updates.map(({ name, body }) => ({ name, body })), [{ name: 'app.json', body: next }]);
});

test('a rejected replacement rename restores the old manifest by its asset ID', (t) => {
  const mock = fixture(t);
  const failed = mock.run('reject');
  assert.equal(failed.status, 1, failed.stderr);
  assert.deepEqual(mock.read().updates.find(({ name }) => name === 'app.json'), { id: 1, name: 'app.json', body: old });
});

test('a lost reply after the replacement renamed is read back as success', (t) => {
  const mock = fixture(t);
  const published = mock.run('lost-reply');
  assert.equal(published.status, 0, published.stderr);
  assert.deepEqual(mock.read().updates.map(({ name, body }) => ({ name, body })), [{ name: 'app.json', body: next }]);
});
