// @vitest-environment happy-dom
// Connecting Claude Code or Codex from the UI alone (P06): every command the UI shows, checked against the CLI that
// runs it. krnld's own words come from krnl/crates/krnld/src/main.rs; Claude Code's and Codex's from their `--help`
// (Claude Code 2.1, Codex CLI 0.177), which CI cannot run, so their exact lines are pinned here.
import { afterAll, afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  claudeMcpCommand,
  codexLoginCommand,
  codexMcpCommand,
  homeAddress,
  krnldPairCommand,
  MAC_APP_KRNLD,
  mcpServerUrl,
  systemOf,
} from '../src/agents/setupCommand';
import { clearActiveHomeClient, setActiveHomeClient } from '../src/homes/active';
import type { ConvexReactClient } from '../src/backend/client';

const KRNLD_MAIN = path.resolve(import.meta.dirname, '../../krnl/crates/krnld/src/main.rs');
const CONF = path.resolve(import.meta.dirname, '../../krnl/crates/krnl-desktop/tauri.conf.json');

test('the krnld command takes the words krnld reads', () => {
  const usage = fs.readFileSync(KRNLD_MAIN, 'utf8');
  // `pair` takes the home's address and the code; `service install` takes --runner as a flag with no value.
  expect(usage).toContain('//! krnld pair <home URL> <code>');
  expect(usage).toMatch(/\/\/! krnld service install\|uninstall\|status .*\[--runner/);
  expect(usage).toMatch(/"--watch" \| "--force" \| "--check" \| "--runner"/);
  for (const system of ['mac', 'linux'] as const) {
    const command = krnldPairCommand({ api: 'https://os.krnl.studio/', code: '7Q4X-M2KD', system })!;
    expect(command).toMatch(/krnld pair https:\/\/os\.krnl\.studio 7Q4X-M2KD && \S*krnld service install --runner$/);
  }
});

test("a Mac's krnld is the one inside the KRNL OS app, where the release puts it", () => {
  const conf = JSON.parse(fs.readFileSync(CONF, 'utf8')) as { productName: string };
  // The app is named for its productName, and the release puts krnld beside the app's program (docs/krnld.md).
  expect(MAC_APP_KRNLD).toBe(`/Applications/${conf.productName}.app/Contents/MacOS/krnld`);
});

const homes: string[] = [];
afterAll(() => homes.forEach((h) => fs.rmSync(h, { recursive: true, force: true })));

/** Runs a command under sh with HOME in a folder of its own, and a stand-in krnld that writes down its arguments.
 *  `command` is given the stand-in's path. */
function runWith(command: (stand: string) => string, { onPath }: { onPath: boolean }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-agent-'));
  homes.push(home);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(home, 'calls');
  const stand = path.join(bin, 'krnld');
  fs.writeFileSync(stand, `#!/bin/sh\nprintf '%s\\n' "$0 $*" >> '${log}'\n`, { mode: 0o755 });
  const r = spawnSync('sh', ['-c', command(stand)], {
    encoding: 'utf8',
    env: { HOME: home, PATH: onPath ? `${bin}:/usr/bin:/bin` : '/usr/bin:/bin' },
  });
  return { r, home, stand, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
}

test('on a Mac it copies krnld out of the app into ~/.local/bin, then pairs it and starts it at login from there', () => {
  const command = krnldPairCommand({ api: 'http://127.0.0.1:47105', code: 'AB12-CD34', system: 'mac' })!;
  expect(command).toContain(`'${MAC_APP_KRNLD}'`);
  // The app's path has a space: it is quoted once, and the copy is what runs.
  const { r, home, calls } = runWith((stand) => command.replace(MAC_APP_KRNLD, stand), { onPath: false });
  expect(r.status, r.stderr).toBe(0);
  const copy = path.join(home, '.local/bin/krnld');
  expect(fs.statSync(copy).mode & 0o777).toBe(0o755);
  expect(calls).toEqual([`${copy} pair http://127.0.0.1:47105 AB12-CD34`, `${copy} service install --runner`]);
});

test('on a Mac a krnld already in ~/.local/bin is kept: it may be newer than the app’s, and running sessions', () => {
  const command = krnldPairCommand({ api: 'https://os.krnl.studio', code: '7Q4X-M2KD', system: 'mac' })!;
  const { r, home, calls } = runWith((stand) => {
    const kept = `mkdir -p "$HOME/.local/bin" && cp '${stand}' "$HOME/.local/bin/krnld" && echo '# kept' >> "$HOME/.local/bin/krnld"`;
    return `${kept} && ${command.replace(MAC_APP_KRNLD, '/nowhere/krnld')}`;
  }, { onPath: false });
  expect(r.status, r.stderr).toBe(0);
  const copy = path.join(home, '.local/bin/krnld');
  expect(fs.readFileSync(copy, 'utf8')).toMatch(/# kept\n$/);
  expect(calls).toEqual([`${copy} pair https://os.krnl.studio 7Q4X-M2KD`, `${copy} service install --runner`]);
});

test('the Mac command needs no shell grouping, so fish runs it as sh and zsh do', () => {
  const command = krnldPairCommand({ api: 'https://os.krnl.studio', code: '7Q4X-M2KD', system: 'mac' })!;
  expect(command.replace(`'${MAC_APP_KRNLD}'`, '')).not.toMatch(/[{}()]/);
});

test('on Linux it runs the krnld on PATH, as the app’s .deb puts it', () => {
  const command = krnldPairCommand({ api: 'https://os.krnl.studio', code: '7Q4X-M2KD', system: 'linux' })!;
  const { r, stand, calls } = runWith(() => command, { onPath: true });
  expect(r.status, r.stderr).toBe(0);
  expect(calls).toEqual([`${stand} pair https://os.krnl.studio 7Q4X-M2KD`, `${stand} service install --runner`]);
  expect(krnldPairCommand({ api: 'https://os.krnl.studio', code: '7Q4X-M2KD', system: 'windows' })).toBeNull();
});

test('the first guess at the device is the browser’s own system', () => {
  expect(systemOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15')).toBe('mac');
  expect(systemOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows');
  expect(systemOf('Mozilla/5.0 (X11; Linux x86_64)')).toBe('linux');
});

test('Claude Code and Codex add KRNL OS as krnl-os, signing in through the browser or with a key', () => {
  const url = mcpServerUrl('https://os.krnl.studio/');
  expect(url).toBe('https://os.krnl.studio/api/mcp');
  expect(claudeMcpCommand({ url })).toBe('claude mcp add --transport http --scope user krnl-os https://os.krnl.studio/api/mcp');
  expect(claudeMcpCommand({ url, key: 'atl_abc' })).toBe(
    'claude mcp add --transport http --scope user krnl-os https://os.krnl.studio/api/mcp --header "Authorization: Bearer atl_abc"',
  );
  expect(codexMcpCommand({ url })).toBe('codex mcp add krnl-os --url https://os.krnl.studio/api/mcp');
  // Codex keeps only the variable's name in its config.
  expect(codexMcpCommand({ url, key: true })).toBe(
    'codex mcp add krnl-os --url https://os.krnl.studio/api/mcp --bearer-token-env-var KRNL_OS_KEY',
  );
  expect(codexLoginCommand).toBe('codex mcp login krnl-os');
});

const remote = { transport: { remote: true, origin: 'https://vps.example.com' }, isClosed: false, homeId: 'vps' };
afterEach(() => clearActiveHomeClient(remote as unknown as ConvexReactClient));

test('the commands name the open home: a remote one in the desktop window is its own address, not 127.0.0.1', () => {
  expect(homeAddress()).toEqual({ site: window.location.origin, api: window.location.origin });
  setActiveHomeClient(remote as unknown as ConvexReactClient);
  expect(homeAddress()).toEqual({ site: 'https://vps.example.com', api: 'https://vps.example.com' });
});
