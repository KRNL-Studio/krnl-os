// What Agents → Connect a device shows, and what setup.sh makes of it.
import { expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fetchKitKey, kitManifestPath, kitUpdateCommand, setupCommand } from '../src/agents/setupCommand';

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

const KEY = 'MCowBQYDK2VwAyEAhgBx5x5sTa+HPYtEc4OwZ+antMMIZt2CVfShOqCRQY8=';

test("a KRNL OS on this computer puts its kit key in the command; a hosted site never does", () => {
  const local = 'http://127.0.0.1:47105';
  expect(setupCommand({ origin: local, api: local, code: 'AB12-CD34', os: 'unix', kitKey: KEY })).toBe(
    `curl -fsSL ${local}/agent/setup.sh | sh -s -- ${local} AB12-CD34 --kit-key ${KEY}`,
  );
  expect(setupCommand({ origin: local, api: local, code: 'AB12-CD34', os: 'windows', kitKey: KEY })).toBe(
    `& ([scriptblock]::Create((irm ${local}/agent/setup.ps1))) ${local} AB12-CD34 -KitKey ${KEY}`,
  );
  expect(setupCommand({ origin, api: origin, code: 'AB12-CD34', os: 'unix', kitKey: KEY })).not.toContain('kit-key');
  expect(setupCommand({ origin: local, api: local, code: 'AB12-CD34', os: 'unix', kitKey: 'MCow; rm -rf ~' })).not.toContain('kit-key');
});

test('the update command names the KRNL OS the device is paired with, not os.krnl.studio', () => {
  const local = 'http://127.0.0.1:47105';
  expect(kitUpdateCommand({ origin: local, os: 'unix' })).toBe(`curl -fsSL ${local}/agent/update.sh | sh -s -- ${local}`);
  expect(kitUpdateCommand({ origin: local, os: 'windows' })).toBe(`& ([scriptblock]::Create((irm ${local}/agent/setup.ps1))) -Update ${local}`);
  expect(kitUpdateCommand({ origin, os: 'unix' })).toBe(`curl -fsSL ${origin}/agent/update.sh | sh -s -- ${origin}`);
  expect(kitManifestPath(local)).toBe('/agent/kit-local.json');
  expect(kitManifestPath(origin)).toBe('/agent/kit.json');
});

test('the kit key is taken only from a core on this computer, and only when it is a key', async () => {
  const answer = (body: string, status = 200) => vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;
  expect(await fetchKitKey('http://127.0.0.1:47105', answer(`${KEY}\n`))).toBe(KEY);
  // An older core answers with the app shell; a hosted site is never asked.
  expect(await fetchKitKey('http://127.0.0.1:47105', answer('<!doctype html>'))).toBeNull();
  expect(await fetchKitKey('http://127.0.0.1:47105', answer('Not found', 404))).toBeNull();
  const hosted = answer(KEY);
  expect(await fetchKitKey(origin, hosted)).toBeNull();
  expect(hosted).not.toHaveBeenCalled();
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
  // The kit key goes with either form, in any place, and reaches the kit check.
  for (const args of [
    ['http://127.0.0.1:9', 'AB12-CD34', '--kit-key', KEY],
    ['--kit-key', KEY, 'http://127.0.0.1:9', 'http://127.0.0.1:9', 'AB12-CD34'],
  ]) {
    const r = setup(...args);
    expect(r.out, args.join(' ')).not.toContain('usage:');
    expect(r.out, args.join(' ')).toMatch(/fetch failed|ECONNREFUSED/);
  }
  // A key for a hosted address is refused before anything is downloaded.
  expect(setup('https://os.krnl.studio', 'AB12-CD34', '--kit-key', KEY).out).toContain('accepted only from KRNL OS on this computer');
  for (const args of [[], ['http://127.0.0.1:9'], ['a', 'b', 'c', 'd'], ['http://127.0.0.1:9', ''], ['http://127.0.0.1:9', 'AB12-CD34', '--kit-key']]) {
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
