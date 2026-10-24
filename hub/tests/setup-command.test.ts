// What Agents → Connect a device shows, and what setup.sh makes of it.
import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setupCommand } from '../src/agents/setupCommand';

const AGENT = path.resolve(import.meta.dirname, '../public/agent');
const origin = 'https://os.krnl.studio';

test('the site is named once when the app and its API share an address', () => {
  expect(setupCommand({ origin, api: origin, code: '7Q4X-M2KD', os: 'unix' })).toBe(
    'curl -fsSL https://os.krnl.studio/agent/setup.sh | sh -s -- https://os.krnl.studio 7Q4X-M2KD',
  );
  expect(setupCommand({ origin, api: `${origin}/`, code: '7Q4X-M2KD', os: 'windows' })).toBe(
    '& ([scriptblock]::Create((irm https://os.krnl.studio/agent/setup.ps1))) https://os.krnl.studio 7Q4X-M2KD',
  );
});

test('a build pointed at an API elsewhere names both, in the order the scripts read them', () => {
  expect(
    setupCommand({ origin: 'http://localhost:5173', api: 'http://localhost:3058', code: 'AB12-CD34', os: 'unix' }),
  ).toBe(
    'curl -fsSL http://localhost:5173/agent/setup.sh | sh -s -- http://localhost:5173 http://localhost:3058 AB12-CD34',
  );
  expect(setupCommand({ origin, api: 'not a url', code: 'AB12-CD34', os: 'windows' })).toContain(
    `${origin} not a url AB12-CD34`,
  );
});

/** Run setup.sh against an address that refuses connections, in a throwaway home. It stops at the kit download. */
function setup(...args: string[]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-setup-'));
  try {
    const r = spawnSync('sh', [path.join(AGENT, 'setup.sh'), ...args], {
      encoding: 'utf8',
      env: { HOME: home, PATH: process.env.PATH ?? '/usr/bin:/bin' },
      timeout: 30_000,
    });
    return { code: r.status, out: r.stdout + r.stderr };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('setup.sh takes <site> <code>, and still the older <site> <api> <code>, and says what it wants otherwise', () => {
  for (const args of [
    ['http://127.0.0.1:9', 'AB12-CD34'],
    ['http://127.0.0.1:9', 'http://127.0.0.1:9', 'AB12-CD34'],
  ]) {
    const r = setup(...args);
    expect(r.out, args.join(' ')).not.toContain('usage:'); // both forms got as far as downloading the kit
    expect(r.out, args.join(' ')).toMatch(/fetch failed|ECONNREFUSED/);
  }
  for (const args of [[], ['http://127.0.0.1:9'], ['a', 'b', 'c', 'd'], ['http://127.0.0.1:9', '']]) {
    const r = setup(...args);
    expect(r.code, args.join(' ')).toBe(1);
    expect(r.out).toContain('usage: setup.sh <site url> <code>');
  }
});

test('the connect scripts speak of KRNL OS and take the short form', () => {
  for (const file of ['setup.sh', 'setup.ps1']) {
    const text = fs.readFileSync(path.join(AGENT, file), 'utf8');
    expect(text.replaceAll('AtlasRunner', ''), file).not.toMatch(/Atlas/); // the task's name stays: renaming it would orphan the old one
    expect(text, file).not.toContain('<atlas api>');
    expect(text, file).toMatch(/<site> <code>/);
  }
});
