import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';

const AGENT = path.resolve(import.meta.dirname, '../public/agent');
const KIT_KEY = 'MCowBQYDK2VwAyEAhgBx5x5sTa+HPYtEc4OwZ+antMMIZt2CVfShOqCRQY8=';

/** Pair against a stand-in for the hub's /api/pair, with a signed-in Claude Code stand-in, so pairing runs
 *  without the network or a real CLI. `site` replaces the stand-in's address when given. */
async function pair(before: object, extra: string[] = [], site?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-pair-'));
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: { key: 'atlas_new', workspace: 'Atlas', label: 'testbox', invited: false } }));
    });
  });
  try {
    const config = path.join(dir, 'agent.json');
    fs.writeFileSync(config, JSON.stringify(before));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho \'{"loggedIn":true}\'\n', { mode: 0o755 });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    // Async: the stand-in server answers on this same event loop while the runner waits for it.
    const out = await new Promise<string>((resolve, reject) => {
      const args = [path.join(AGENT, 'atlas-runner.mjs'), '--pair', site ?? `http://127.0.0.1:${port}`, 'CODE12345', '--device', 'testbox', ...extra];
      const child = spawn(process.execPath, args, {
        env: { ...process.env, ATLAS_CONFIG: config, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
      });
      let text = '';
      child.stdout.on('data', (c) => (text += c));
      child.stderr.on('data', (c) => (text += c));
      const timer = setTimeout(() => child.kill(), 30_000);
      child.on('error', reject);
      child.on('close', () => {
        clearTimeout(timer);
        resolve(text);
      });
    });
    return { out, config: JSON.parse(fs.readFileSync(config, 'utf8')) };
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Re-pairing a device rewrites its config. An owner who turned automatic kit updates off must stay off (AG-18).
test('setting a device up again keeps its autoUpdate choice', async () => {
  const { out, config } = await pair({ url: 'http://old.test', key: 'atlas_old', device: 'testbox', agents: {}, autoUpdate: false });
  expect(out).toContain('connected to Atlas');
  expect(config).toMatchObject({ key: 'atlas_new', device: 'testbox', autoUpdate: false });
});

// A KRNL OS on this computer vouches for its kit with a key the setup command carries (atlas-kit.mjs kitTrust).
test('pairing with KRNL OS on this computer keeps the kit key from the command, and only from it', async () => {
  const paired = await pair({ url: 'http://old.test', key: 'atlas_old', device: 'testbox', agents: {} }, ['--kit-key', KIT_KEY]);
  expect(paired.out).toContain('connected to Atlas');
  expect(paired.config.kitKey).toBe(KIT_KEY);
  // Pairing again without one drops the old key: it vouched for another home's kit.
  const again = await pair({ url: 'http://old.test', key: 'atlas_old', device: 'testbox', agents: {}, kitKey: KIT_KEY });
  expect(again.config.kitKey).toBeUndefined();
});

test('a kit key is refused for an address that is not on this computer, or when it is not a key', async () => {
  const before = { url: 'http://old.test', key: 'atlas_old', device: 'testbox', agents: {} };
  for (const [extra, site] of [
    [['--kit-key', KIT_KEY], 'https://os.krnl.studio'],
    [['--kit-key', 'not-a-key'], undefined],
  ] as const) {
    const r = await pair(before, [...extra], site);
    expect(r.out).toContain('--kit-key takes the key a KRNL OS on this computer shows');
    expect(r.config).toEqual(before);
  }
});
