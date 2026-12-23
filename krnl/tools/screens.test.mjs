import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { aborted, connectorsStatus, contactSheet, defaultSteps, desktopWindow, failsStep, fill, matrix, NATIVE, PROBES, shotName, solidPng, stopThenRemove } from './screens.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const source = fs.readFileSync(path.join(here, 'screens.mjs'), 'utf8');
const read = (file) => fs.readFileSync(path.join(repo, file), 'utf8');

test('local mode leaves out what a local workspace does not have, and opens its own tabs', () => {
  const local = defaultSteps('local');
  for (const gone of ['/w/{ws}/settings/members', '/w/{ws}/settings/codes', 'click:button:Invite', 'click:button:Share', '/w/{ws}/p/{project}/settings/members']) {
    assert.ok(!local.includes(gone), `local opens ${gone}`);
  }
  // A route that redirects fails its own step, so a hidden tab needs no `at:` after it.
  for (const tab of ['/w/{ws}/settings/sharing', '/w/{ws}/settings/connectors']) assert.ok(local.includes(tab), `local misses ${tab}`);
});

test('hosted mode opens Members, invite codes, the invite dialog and Share, and no local tab', () => {
  const hosted = defaultSteps('hosted');
  for (const step of ['/w/{ws}/settings/members', '/w/{ws}/settings/codes', 'click:button:Invite', '/w/{ws}/p/{project}/settings/members']) {
    assert.ok(hosted.includes(step), `hosted misses ${step}`);
  }
  assert.ok(!hosted.some((s) => /settings\/(sharing|connectors)/.test(s)));
  // Share is a button beside a project's tabs, and on a phone a line in their menu.
  const before = (steps) => steps.slice(0, steps.indexOf('dialog:Share Walk Launch')).slice(-2);
  assert.deepEqual(before(hosted), ['/w/{ws}/p/{project}', 'click:button:Share']);
  assert.deepEqual(before(defaultSteps('hosted', true)), ['click:button:More', 'click:menuitem:Share']);
});

test('both modes start where a new person starts: the welcome screen', () => {
  for (const mode of ['local', 'hosted']) assert.equal(defaultSteps(mode)[0], '/welcome');
});

test('both modes open Welcome, Today, About me, Decisions, Projects, New project, an App Page, Export, the project settings tabs and the overlays', () => {
  for (const mode of ['local', 'hosted']) {
    const steps = defaultSteps(mode);
    for (const step of [
      '/welcome',
      '/w/{ws}/today',
      '/w/{ws}/projects',
      '/w/{ws}/projects/new',
      'see:launch-notes.txt',
      'dialog:New issue',
      'dialog:Connect a device',
      '/w/{ws}/about',
      '/w/{ws}/decided',
      '/w/{ws}/p/{project}/decided',
      '/w/{ws}/p/{project}/apps/{appPage}',
      '/w/{ws}/settings/export',
      '/w/{ws}/p/{project}/settings/tools',
      '/w/{ws}/p/{project}/settings/danger',
      'click:button:Connect a device',
      'press:ControlOrMeta+k',
      'dialog:Find or do anything',
      'dialog:Keyboard shortcuts',
      'see:checklist.txt',
    ]) {
      assert.ok(steps.includes(step), `${mode} misses ${step}`);
    }
    // Every overlay opened is named, checked, and seen to close again, so the next route is not opened under it.
    steps.forEach((s, i) => {
      if (!s.startsWith('dialog:')) return;
      assert.notEqual(s, 'dialog:', `${mode}: a dialog is checked without its name`);
      assert.deepEqual(steps.slice(i + 1, i + 3), ['press:Escape', 'closed:'], `${mode}: ${s} is not seen to close`);
    });
    // Old addresses (archive and rules are project settings tabs now, canvases and app pages are in Docs, and connections is Your AIs) are not opened.
    for (const old of ['/w/{ws}/p/{project}/archive', '/w/{ws}/p/{project}/rules', '/connections', '/w/{ws}/connections', '/w/{ws}/boards', '/w/{ws}/p/{project}/boards', '/w/{ws}/p/{project}/apps']) assert.ok(!steps.includes(old), `${mode} opens ${old}`);
    assert.ok(!steps.some((s) => s.startsWith('at:')), `${mode} checks a route with at:, which the route step does itself`);
  }
  assert.ok(defaultSteps('hosted').includes('dialog:Invite to Screens'));
});

test('the dialogs it names are dialogs the UI has', () => {
  // Where each one's title is written. A dialog with no line here fails, so one that is renamed or moved is seen.
  const titles = {
    'New issue': ['hub/src/issues/NewIssue.tsx', "'New issue'"],
    'Connect a device': ['hub/src/agents/ConnectDevice.tsx', "'Connect a device'"],
    'Invite to Screens': ['hub/src/pages/InvitePeople.tsx', '`Invite to ${w.workspace.name}`'],
    'Share Walk Launch': ['hub/src/share/Share.tsx', '>Share {project.name}</DialogTitle>'],
    'Find or do anything': ['hub/src/shell/find/Find.tsx', 'title="Find or do anything"'],
    'Keyboard shortcuts': ['hub/src/shell/ShortcutSheet.tsx', '<DialogTitle>Keyboard shortcuts</DialogTitle>'],
  };
  // The two that name a workspace or a project name the ones the run makes.
  for (const made of ["'workspaces:create', { name: 'Screens' }", "name: 'Walk Launch' }"]) assert.ok(source.includes(made), `the run does not make ${made}`);
  for (const steps of [defaultSteps('local'), defaultSteps('hosted'), defaultSteps('hosted', true)]) {
    for (const s of steps.filter((x) => x.startsWith('dialog:'))) {
      const name = s.slice(7);
      assert.ok(titles[name], `no file is named for the dialog "${name}"`);
      const [file, title] = titles[name];
      assert.ok(read(file).includes(title), `${file} has no title "${name}"`);
    }
  }
});

test('every name a default step uses is one the run makes', () => {
  const made = new Set([...source.matchAll(/await step\('(\w+)'/g)].map((m) => m[1]));
  for (const mode of ['local', 'hosted']) {
    for (const s of defaultSteps(mode)) {
      for (const [, name] of s.matchAll(/\{(\w+)\}/g)) assert.ok(made.has(name), `${s} names {${name}}, which the run does not make`);
    }
  }
});

test('the workspace tabs it opens are tabs Settings has', () => {
  const settings = read('hub/src/pages/Settings.tsx');
  const tabs = new Set([...settings.matchAll(/\{ key: '(\w+)', label:/g)].map((m) => m[1]));
  for (const mode of ['local', 'hosted']) {
    for (const s of defaultSteps(mode)) {
      const tab = /^\/w\/\{ws\}\/settings\/(\w+)$/.exec(s)?.[1];
      if (tab) assert.ok(tabs.has(tab), `Settings has no ${tab} tab`);
    }
  }
  const project = read('hub/src/pages/ProjectSettings.tsx');
  const projectTabs = new Set([...project.matchAll(/\{ key: '(\w+)', label:/g)].map((m) => m[1]));
  for (const s of defaultSteps('hosted')) {
    const tab = /\/p\/\{project\}\/settings\/(\w+)$/.exec(s)?.[1];
    if (tab) assert.ok(projectTabs.has(tab), `project settings has no ${tab} tab`);
  }
});

test('the stand-in window is the desktop window: its token, a Linux platform, and a native side', async () => {
  const window = { location: { origin: 'http://127.0.0.1:4321' } };
  vm.runInNewContext(`(${desktopWindow})(${JSON.stringify({ origin: 'http://127.0.0.1:4321', token: 'launch', name: 'Screen Check', answers: NATIVE })})`, { window, Object, Promise });
  assert.deepEqual({ ...window.__KRNL_LOCAL__ }, { token: 'launch', name: 'Screen Check', windowLabel: 'main-0', platform: 'linux' });
  assert.ok(Object.isFrozen(window.__KRNL_LOCAL__));
  assert.throws(() => Object.defineProperty(window, '__KRNL_LOCAL__', { value: {} }));
  // Read back through JSON: the page's objects come from another realm.
  assert.deepEqual(JSON.parse(JSON.stringify(await window.__TAURI_INTERNALS__.invoke('local_runner_status'))), { state: 'not_installed' });
  assert.equal(await window.__TAURI_INTERNALS__.invoke('cloud_account', { list: true }), null);
  await assert.rejects(window.__TAURI_INTERNALS__.invoke('remote_home_move'));
  assert.deepEqual([...window.__screensRefused], ['remote_home_move']);
});

test("the stand-in gives the token to the core's pages only", () => {
  const window = { location: { origin: 'null' } };
  vm.runInNewContext(`(${desktopWindow})(${JSON.stringify({ origin: 'http://127.0.0.1:4321', token: 'launch', name: 'Screen Check', answers: NATIVE })})`, { window, Object, Promise });
  assert.deepEqual(Object.keys(window), ['location']);
});

test('a failed request fails its step, but for dropped requests', () => {
  assert.equal(failsStep('/api/rpc', 500), true);
  assert.equal(failsStep('/api/native/connectors', 404), true);
  // Settings, Devices no longer asks a core without invites for them, so their 404 is a failure too.
  assert.equal(PROBES.size, 0);
  assert.equal(failsStep('/api/admin/devices', 404), true);
  assert.equal(failsStep('/api/admin/invites', 404), true);
  assert.equal(failsStep('/w/x', 200), false);
  assert.equal(aborted('net::ERR_ABORTED'), true);
  assert.equal(aborted('Load request cancelled'), true);
  assert.equal(aborted('net::ERR_CONNECTION_REFUSED'), false);
  // Settings, Devices asks a core's config before its admin routes.
  assert.ok(read('hub/src/pages/SettingsServerDevices.tsx').includes("'/api/config'"));
});

test('--all runs each mode at 1440 and 390, light and dark, each into its own folder', () => {
  const runs = matrix();
  assert.equal(runs.length, 8);
  assert.equal(new Set(runs.map((r) => r.name)).size, 8);
  for (const mode of ['hosted', 'local']) {
    for (const width of [1440, 390]) {
      for (const theme of ['light', 'dark']) assert.ok(runs.some((r) => r.mode === mode && r.width === width && r.theme === theme), `no ${mode} ${width} ${theme}`);
    }
  }
});

test('the stand-in answers only commands the UI asks for', () => {
  const hub = path.join(repo, 'hub', 'src');
  const files = fs.readdirSync(hub, { recursive: true }).filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && !f.includes('__tests__'));
  const ui = files.map((f) => fs.readFileSync(path.join(hub, f), 'utf8')).join('\n');
  for (const command of Object.keys(NATIVE)) assert.ok(ui.includes(`'${command}'`), `the UI never asks for ${command}`);
});

test('the stand-in connectors status lists every connector the UI knows, all off', () => {
  const union = /export type ConnectorId = ([^;]+);/.exec(read('hub/src/connectors/nativeConnectors.ts'))[1];
  const ids = [...union.matchAll(/'([\w-]+)'/g)].map((m) => m[1]).sort();
  const status = connectorsStatus();
  assert.deepEqual(status.connectors.map((c) => c.id).sort(), ids);
  assert.ok(status.connectors.every((c) => !c.enabled && !c.configured));
  assert.equal(status.sidecar.state, 'stopped');
});

test('steps fill in what the run made, and name their screenshots safely', () => {
  assert.equal(fill('/w/{ws}/p/{project}/x/{missing}', { ws: 'w1', project: 'p1' }), '/w/w1/p/p1/x/{missing}');
  assert.equal(shotName(3, '/w/{ws}/settings'), '03-w-ws-settings.png');
  assert.equal(shotName(12, 'press:?'), '12-press.png');
});

test('the contact sheet shows every screenshot under its step, marks failures, and escapes', () => {
  const html = contactSheet('local <1440>', [
    { template: 'see:<b>', shot: '/out/01-see-b.png', bad: true },
    { template: '/w/{ws}/inbox', shot: '/out/02-w-ws-inbox.png', bad: false },
    { template: 'press:Escape', shot: null, bad: false },
  ]);
  assert.match(html, /<title>local &lt;1440&gt;<\/title>/);
  assert.match(html, /<figure class="bad"><img src="01-see-b.png"><figcaption>FAIL see:&lt;b&gt;/);
  assert.match(html, /<img src="02-w-ws-inbox.png"><figcaption>\/w\/\{ws\}\/inbox/);
  assert.equal(html.match(/<figure/g).length, 2);
});

test('cleanup waits for the core to leave before removing its folder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-screens-test-'));
  // A core that writes into its folder as it shuts down, as krnl-serve checkpoints its database.
  const core = spawn(
    process.execPath,
    [
      '-e',
      `const fs = require('fs');
       process.on('SIGTERM', () => setImmediate(() => { fs.mkdirSync(process.argv[1] + '/blobs', { recursive: true }); fs.writeFileSync(process.argv[1] + '/blobs/late', 'x'); process.exit(0); }));
       console.log('ready'); setInterval(() => {}, 1000);`,
      dir,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  await new Promise((resolve) => core.stdout.once('data', resolve));
  await stopThenRemove(core, dir, false);
  // Only once the core has surely gone: a core still running could write the folder back after the look.
  if (core.exitCode === null && core.signalCode === null) await once(core, 'exit');
  assert.ok(core.exitCode === 0, `the core ended with ${core.exitCode ?? core.signalCode}`);
  assert.ok(!fs.existsSync(dir), 'the folder is back: it was removed before the core had left');
});

test('cleanup keeps the folder with --keep, and kills a core that ignores SIGTERM', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-screens-test-'));
  const core = spawn(process.execPath, ['-e', `process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => core.stdout.once('data', resolve));
  await stopThenRemove(core, dir, true, 50);
  assert.equal(core.signalCode, 'SIGKILL');
  assert.ok(fs.existsSync(dir));
  fs.rmSync(dir, { recursive: true });
});

test('the attached picture is a real PNG of the size asked for', () => {
  const png = solidPng(4, 3, [1, 2, 3]);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.readUInt32BE(16), 4);
  assert.equal(png.readUInt32BE(20), 3);
  // IHDR's checksum, as zlib computes it.
  assert.equal(png.readUInt32BE(29), zlib.crc32(png.subarray(12, 29)));
  const idat = png.indexOf('IDAT');
  const pixels = zlib.inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
  assert.deepEqual([...pixels.subarray(0, 7)], [0, 1, 2, 3, 1, 2, 3]);
  assert.equal(pixels.length, 3 * (1 + 4 * 3));
});
