import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';

const AGENT = path.resolve(import.meta.dirname, '../public/agent');

// Re-pairing a device rewrites its config. An owner who turned automatic kit updates off must stay off (AG-18).
test('setting a device up again keeps its autoUpdate choice', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-pair-'));
  // A stand-in for the hub's /api/pair, and a signed-in Claude Code, so pairing runs without the network or a real CLI.
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: { key: 'atlas_new', workspace: 'Atlas', label: 'testbox', invited: false } }));
    });
  });
  try {
    const config = path.join(dir, 'agent.json');
    fs.writeFileSync(config, JSON.stringify({ url: 'http://old.test', key: 'atlas_old', device: 'testbox', agents: {}, autoUpdate: false }));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho \'{"loggedIn":true}\'\n', { mode: 0o755 });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    // Async: the stand-in server answers on this same event loop while the runner waits for it.
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(AGENT, 'atlas-runner.mjs'), '--pair', `http://127.0.0.1:${port}`, 'CODE12345', '--device', 'testbox'], {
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
    expect(out).toContain('connected to Atlas');
    expect(JSON.parse(fs.readFileSync(config, 'utf8'))).toMatchObject({ key: 'atlas_new', device: 'testbox', autoUpdate: false });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
