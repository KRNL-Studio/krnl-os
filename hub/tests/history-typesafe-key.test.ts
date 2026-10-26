// @vitest-environment node
// set-typesafe-key (KOB-57): the key for Jev is read from stdin into agent.json, readable only by its owner, and never printed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { setTypesafeKey } from '../public/agent/atlas-history.mjs';

const cli = path.resolve(__dirname, '../public/agent/atlas-history.mjs');
const KEY = 'ts_live_9f8e7d6c5b4a39281706f5e4d3c2b1a0';

function device() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'typesafe-key-'));
  const file = path.join(dir, 'agent.json');
  fs.writeFileSync(file, JSON.stringify({ url: 'https://os.example.test', key: 'atlas_device_key' }), { mode: 0o644 });
  const run = (args: string[], input: string) => {
    const r = spawnSync(process.execPath, [cli, 'set-typesafe-key', ...args], {
      input,
      encoding: 'utf8',
      env: { ...process.env, ATLAS_CONFIG: file, TYPESAFE_API_KEY: '' },
    });
    return { status: r.status, said: `${r.stdout}${r.stderr}` };
  };
  return {
    file,
    run,
    saved: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    mode: () => fs.statSync(file).mode & 0o777,
  };
}

test('the key from stdin is saved with mode 600 beside the device settings, and nothing printed shows it', () => {
  const d = device();
  const r = d.run([], `${KEY}\n`);
  expect(r.status).toBe(0);
  expect(r.said).toContain('Saved your TypeSafe key');
  expect(r.said).not.toContain(KEY);
  expect(r.said).not.toContain(KEY.slice(0, 12));
  expect(d.saved()).toEqual({ url: 'https://os.example.test', key: 'atlas_device_key', typesafeKey: KEY });
  expect(d.mode()).toBe(0o600);
  expect(fs.readdirSync(path.dirname(d.file))).toEqual(['agent.json']);
});

test('a key given as an argument is not taken, and an empty or odd one changes nothing', () => {
  const d = device();
  const before = fs.readFileSync(d.file, 'utf8');
  for (const [args, input] of [
    [[KEY], ''],
    [[], '   \n'],
    [[], 'two words\n'],
  ] as const) {
    const r = d.run([...args], input);
    expect(r.status).toBe(1);
    expect(r.said).toMatch(/nothing changed/);
    expect(r.said).not.toContain(KEY);
    expect(fs.readFileSync(d.file, 'utf8')).toBe(before);
  }
});

test('--remove takes the key out and keeps the rest', () => {
  const d = device();
  d.run([], KEY);
  const r = d.run(['--remove'], '');
  expect(r.status).toBe(0);
  expect(r.said).not.toContain(KEY);
  expect(d.saved()).toEqual({ url: 'https://os.example.test', key: 'atlas_device_key' });
  expect(d.mode()).toBe(0o600);
});

test('a linked config is refused, for set and remove alike, and the file it points to keeps what it had', () => {
  const d = device();
  const target = path.join(path.dirname(d.file), 'real.json');
  fs.writeFileSync(target, JSON.stringify({ url: 'https://os.example.test', typesafeKey: 'ts_old_0123456789abcdef' }), {
    mode: 0o644,
  });
  fs.rmSync(d.file);
  fs.symlinkSync(target, d.file);
  for (const args of [[], ['--remove']]) {
    const r = d.run(args, `${KEY}\n`);
    expect(r.status).toBe(1);
    expect(r.said).toMatch(/is a link\. Point ATLAS_CONFIG at the file itself; nothing changed/);
    expect(r.said).not.toContain('ts_old_0123456789abcdef');
    expect(fs.lstatSync(d.file).isSymbolicLink()).toBe(true);
  }
  expect(JSON.parse(fs.readFileSync(target, 'utf8')).typesafeKey).toBe('ts_old_0123456789abcdef');
});

test('a config that is not a settings object is refused without quoting it', () => {
  const d = device();
  const stored = 'ts_stored_fedcba9876543210';
  for (const body of [
    JSON.stringify(JSON.stringify({ typesafeKey: stored })),
    `{"typesafeKey": "${stored}"`,
    `["${stored}"]`,
    'null',
  ]) {
    fs.writeFileSync(d.file, body, { mode: 0o600 });
    const r = d.run([], `${KEY}\n`);
    expect(r.status).toBe(1);
    expect(r.said).toMatch(/nothing changed/);
    expect(r.said).not.toContain(stored.slice(0, 12));
    expect(r.said).not.toContain(KEY.slice(0, 12));
    expect(fs.readFileSync(d.file, 'utf8')).toBe(body);
  }
});

test('removing a key that is not there writes nothing', () => {
  const d = device();
  const before = fs.readFileSync(d.file, 'utf8');
  const r = d.run(['--remove'], '');
  expect(r.status).toBe(0);
  expect(r.said).toContain('There is no TypeSafe key');
  expect(fs.readFileSync(d.file, 'utf8')).toBe(before);
  expect(d.mode()).toBe(0o644);
});

const leftovers = (file: string) => fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith('.tmp'));

test.skipIf(process.platform === 'win32')('a write cut short leaves the settings as they were and says so', () => {
  const d = device();
  // Settings bigger than the 512 bytes the shell allows a file below, so the new config cannot be written whole.
  const before = JSON.stringify({ url: 'https://os.example.test', key: 'atlas_device_key', notes: 'n'.repeat(2000) });
  fs.writeFileSync(d.file, before);
  const r = spawnSync(
    'sh',
    ['-c', `trap '' XFSZ; ulimit -f 1; exec "$0" "$1" set-typesafe-key`, process.execPath, cli],
    {
      input: `${KEY}\n`,
      encoding: 'utf8',
      env: { ...process.env, ATLAS_CONFIG: d.file, TYPESAFE_API_KEY: '' },
    },
  );
  expect(r.status).not.toBe(0);
  expect(`${r.stdout}${r.stderr}`).toContain('Cannot write');
  expect(`${r.stdout}${r.stderr}`).not.toContain('Saved');
  expect(fs.readFileSync(d.file, 'utf8')).toBe(before);
  expect(leftovers(d.file)).toEqual([]);
});

test('a config replaced while the key is typed is left alone', async () => {
  const d = device();
  const other = path.join(path.dirname(d.file), 'other.json');
  fs.writeFileSync(other, JSON.stringify({ url: 'https://elsewhere.example.test' }));
  const read = async () => {
    // Another file takes the config's place between the read and the write.
    fs.renameSync(other, d.file);
    return KEY;
  };
  await expect(setTypesafeKey({ read, file: d.file, log: () => {} })).rejects.toThrow(
    'changed while the new settings were written; nothing changed.',
  );
  expect(d.saved()).toEqual({ url: 'https://elsewhere.example.test' });
  expect(leftovers(d.file)).toEqual([]);
});
