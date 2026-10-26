// @vitest-environment node
// set-typesafe-key (KOB-57): the key for Jev is read from stdin into agent.json, readable only by its owner, and never printed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';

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
