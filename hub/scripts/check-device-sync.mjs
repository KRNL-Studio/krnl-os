// Headless Settings journey. --screenshots stubs only the sync controls; --real uses the cores as supplied.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { chromium, expect } from '@playwright/test';
import { ADMISSION_ERRORS, ARTIFACTS, ENROLLMENT_ERRORS, fakeSync, HTTP_ERRORS, IMPORT_ATTACHMENT_REFUSAL, IMPORT_REPAIR_ERRORS, SOURCE_ENROLLMENT_ERRORS, TEST_TOKEN } from '../tests/helpers/sync-control.ts';
import { SYNC_ERRORS } from '../src/sync/controls.ts';

const { values } = parseArgs({
  options: {
    core: { type: 'string' }, ui: { type: 'string' }, scratch: { type: 'string' },
    out: { type: 'string' }, screenshots: { type: 'boolean' }, real: { type: 'boolean' },
  },
});
if (!values.core || !values.ui || !values.scratch || !values.out || !!values.screenshots === !!values.real) {
  throw new Error('Pass --core FILE --ui DIR --scratch DIR --out DIR and either --screenshots or --real');
}
await mkdir(values.out, { recursive: true });
const dir = await mkdtemp(path.join(values.scratch, 'device-sync-'));
const button = (page, name) => page.getByRole('button', { name, exact: true });
const box = (page, name) => page.getByRole('textbox', { name, exact: true });
const press = (page, name) => button(page, name).click();
const fill = (page, name, value) => box(page, name).fill(value);
const directConnection = 'Connect devices directly';
const otherAddress = 'Other device’s address';
const addAddress = 'Add device address';
const addressSaved = (page) => page.getByText('Device address saved.', { exact: true });
const status = (page, name) => expect(page.getByRole('region', { name: 'Device sync' }).getByText(name, { exact: true }))
  .toBeVisible({ timeout: 45_000 });

function core(name, { rollout = true } = {}) {
  const folder = path.join(dir, name);
  const key = randomBytes(32).toString('hex');
  const root = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  let process;
  let url;
  let port = '0';
  const retries = new Set();
  const replies = [];
  const record = (route, body, status, reply) => {
    if (!values.real) return;
    let call;
    let answer;
    if (route === '/api/sync' && body.action !== 'status') {
      call = Object.fromEntries(Object.entries(body).map(([key, value]) =>
        [key, ['action', 'workspaceId', 'deviceName', 'personName', 'paused'].includes(key) ? value : '[redacted]']));
      answer = !reply?.status ? { error: codeOf(reply?.error) } : Object.fromEntries(Object.entries(reply).map(([key, value]) =>
        [key, key === 'status' ? publicStatus(value) : value === null ? null : '[redacted]']));
    } else if (route === '/api/rpc') {
      // Keep the exact method and error code on failed app requests. The args may contain user text.
      const failures = body.calls.flatMap(({ kind, path, args }, index) => {
        const result = reply?.results?.[index];
        return status >= 400 || result?.status === 'error' ? [{
          call: { kind, path, args: Object.fromEntries(Object.keys(args ?? {}).map((key) => [key, '[redacted]'])) },
          answer: { error: codeOf(result?.errorData?.code ?? result?.code ?? reply?.error) },
        }] : [];
      });
      if (!failures.length) return;
      call = failures.map((entry) => entry.call);
      answer = failures.map((entry) => entry.answer);
    } else return;
    replies.push(JSON.stringify({ device: name, route, call, http: status, answer }));
    if (replies.length > 30) replies.shift();
  };
  const requestReply = async (route, body) => {
    const response = await fetch(url + route, {
      method: 'POST', cache: 'no-store',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const reply = await response.json().catch(() => null);
    record(route, body, response.status, reply);
    return { http: response.status, reply };
  };
  return {
    get url() { return url; },
    get pid() { return process?.pid; },
    token,
    retries,
    replies,
    record,
    requestReply,
    async start() {
      await mkdir(folder, { recursive: true });
      process = spawn(values.core, [
        '--db', path.join(folder, 'local.db'), '--key-hex', key, '--device-root-hex', root,
        '--sync-loopback', '--port', port, '--ui', values.ui, '--token', token, '--name', name,
      ], {
        cwd: folder,
        env: {
          PATH: '/usr/bin:/bin', HOME: folder, TMPDIR: folder, RUST_LOG: 'krnl_api::sync_control=debug',
          ...(rollout ? { KRNL_SYNC_ROLLOUT: '1' } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stderr = createInterface({ input: process.stderr });
      stderr.on('line', (line) => {
        // Report only known diagnostic categories. Never save the core's raw stderr.
        if (!line.includes('sync round will retry')) return;
        const categories = [
          'missing direct endpoint', 'could not connect', 'timed out', 'deadline has elapsed',
          'connection closed', 'permission denied', 'signed peer', 'busy', 'already running',
        ];
        retries.add(categories.find((category) => line.includes(category)) ?? 'sync round failed');
      });
      // The startup announcement contains the launch credential. Never write it to a log.
      const lines = createInterface({ input: process.stdout });
      let timer;
      try {
        const line = await Promise.race([
          once(lines, 'line').then(([message]) => message),
          once(process, 'exit').then(([code]) => { throw new Error(`${name}: core exited during startup (${code})`); }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${name}: core startup timed out`)), 30_000); }),
        ]);
        const address = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(JSON.parse(line).url);
        if (!address) throw new Error(`${name}: core did not announce a loopback address`);
        [url, port] = address;
      } finally {
        clearTimeout(timer);
        lines.close();
      }
    },
    async stop() {
      if (!process || process.exitCode !== null || process.signalCode) return;
      const done = once(process, 'exit');
      process.kill('SIGINT');
      const timeout = setTimeout(() => process.kill('SIGKILL'), 5000);
      try { await done; } finally { clearTimeout(timeout); }
    },
    async request(route, body) {
      const { http, reply } = await requestReply(route, body);
      if (http < 200 || http >= 300 || !reply) throw new Error(`${name}: ${route} refused a request (${http})`);
      return reply;
    },
  };
}

function codeOf(value) {
  return typeof value === 'string' && /^[a-z_]{1,64}$/.test(value) ? value : 'no_remote_error_code';
}

function publicStatus({ address, state, optedIn, rolloutEnabled, paused, restartRequired, recoveryWordsPending, workspaceId, personId, userId, attachments, relayUrl, relayRestartRequired, syncPath }) {
  return { state, optedIn, rolloutEnabled, paused, restartRequired, recoveryWordsPending, workspaceId, personId, userId,
    address: address ? '[redacted]' : null,
    relayUrl: relayUrl ? '[redacted]' : relayUrl,
    relayRestartRequired,
    syncPath: syncPath?.kind === 'relay' ? { kind: 'relay', host: '[redacted]' } : syncPath,
    attachments: attachments && {
      pendingFiles: Number.isSafeInteger(attachments.pendingFiles) ? attachments.pendingFiles : null,
      pendingBytes: Number.isSafeInteger(attachments.pendingBytes) ? attachments.pendingBytes : null,
      blockedReason: attachments.blockedReason === 'disk_full' ? 'disk_full' : null,
    } };
}

async function rpc(core, kind, method, args) {
  const { results: [result] } = await core.request('/api/rpc', { calls: [{ kind, path: method, args }] });
  if (result.status !== 'success') throw new Error(`${method} failed in the isolated core`);
  return result.value;
}

async function tab(browser, profile, width) {
  const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 950 }, isMobile: width === 390, hasTouch: width === 390 });
  // Keep even the browser journey's transfers off the operating system clipboard.
  await page.addInitScript((token) => {
    Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token, name: 'Device test' } });
    Object.defineProperty(navigator.clipboard, 'writeText', { value: async (value) => { window.syncFixtureClipboard = value; } });
  }, profile.token);
  if (values.real) page.on('response', async (response) => {
    const route = new URL(response.url()).pathname;
    const request = response.request();
    if (!['/api/sync', '/api/rpc'].includes(route) || request.method() !== 'POST') return;
    try {
      const call = request.postDataJSON();
      if (call?.action === 'status') return;
      profile.record(route, call, response.status(), await response.json().catch(() => null));
    } catch {
      // The browser can close between the response notification and reading its body.
    }
  });
  return page;
}

async function copy(page, name) {
  await press(page, `Copy ${name}`);
  await expect(page.getByText('Copied.', { exact: true })).toBeVisible();
  const value = await page.evaluate(() => {
    const text = window.syncFixtureClipboard;
    delete window.syncFixtureClipboard;
    return text;
  });
  if (!value) throw new Error(`${name}: no text was copied`);
  return value;
}

async function mock(page, fake, core) {
  await page.route('**/api/sync', (route) => {
    const token = route.request().headers().authorization;
    const result = fake.reply(route.request().postDataJSON(), token === `Bearer ${core.token}` ? `Bearer ${TEST_TOKEN}` : '');
    return route.fulfill({ status: result.status, json: result.body });
  });
  let accountReads = 0;
  await page.route('**/api/rpc', (route) => {
    const { calls } = route.request().postDataJSON();
    const { state, attachments, userId } = fake.status;
    const receivingFiles = state === 'catching_up' && (attachments?.pendingFiles ?? 0) > 0;
    if ((!receivingFiles && state !== 'up_to_date') || !userId ||
        !calls.every((call) => call.kind === 'query' && call.path === 'users:me')) return route.continue();
    accountReads++;
    return route.fulfill({ json: { results: calls.map(() => ({ status: 'success', value: fake.user })) } });
  });
  return () => accountReads;
}

async function settingsFromWelcome(page, profile) {
  await page.goto(profile.url + '/welcome');
  await expect(button(page, 'Create workspace')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('krnl:open-settings')));
  await expect(page).toHaveURL(profile.url + '/settings');
  await expect(page.getByRole('heading', { name: 'Device sync', exact: true })).toBeVisible();
}

async function shot(page, width, name, requiredStatus, section = 'Device sync', focus) {
  const heading = page.getByRole('heading', { name: section, exact: true });
  const region = page.getByRole('region', { name: section, exact: true });
  if (await heading.count()) {
    await region.evaluate((node) => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
    const fits = await region.evaluate((el) => {
      const panel = el.getBoundingClientRect();
      return el.scrollWidth <= el.clientWidth + 2 &&
        [...el.querySelectorAll('input, textarea, button, [role="checkbox"]')].every((child) => {
          const bounds = child.getBoundingClientRect();
          if (bounds.width <= 1 || bounds.height <= 1 || child.getAttribute('aria-hidden') === 'true') return true;
          return bounds.left >= panel.left - 2 && bounds.right <= panel.right + 2;
        });
    });
    if (!fits) throw new Error(`${width}px ${name} overflows the Settings panel`);
  }
  if (!(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2))) {
    throw new Error(`${width}px ${name} overflows the page`);
  }
  for (const dialog of await page.getByRole('dialog').or(page.getByRole('alertdialog')).all()) {
    const bounds = await dialog.evaluate((node) => {
      const { left, right, top, bottom } = node.getBoundingClientRect();
      const css = getComputedStyle(node);
      return { left, right, top, bottom, viewport: [innerWidth, innerHeight],
        position: css.position, transform: css.transform, translate: css.translate,
        inset: [css.left, css.right, css.top, css.bottom], scroll: [scrollX, scrollY] };
    });
    const [viewportWidth, viewportHeight] = bounds.viewport;
    if (bounds.left < -2 || bounds.right > viewportWidth + 2 || bounds.top < -2 || bounds.bottom > viewportHeight + 2) {
      throw new Error(`${width}px ${name} overlaps the viewport edge: ${JSON.stringify(bounds)}`);
    }
  }
  if (focus) {
    await focus.scrollIntoViewIfNeeded();
    await focus.evaluate((node) => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await expect(focus).toBeInViewport();
  }
  const capture = () => page.screenshot({ path: path.join(values.out, `${width}-${name}.png`), animations: 'disabled' });
  if (!requiredStatus) {
    await capture();
    return;
  }
  // Catch-up can briefly resume after opening another page. Capture a settled state.
  const label = region.getByText(requiredStatus, { exact: true });
  await expect(async () => {
    await expect(label).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 2700));
    await expect(label).toBeVisible({ timeout: 500 });
    await capture();
    await expect(label).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 40_000 });
}

const screenContents = {
  create: 'Turn on device sync',
  'save-recovery-words': 'Save your recovery words',
  'recovery-words-pending-after-relaunch': 'Recovery words still need to be saved',
  'recovery-words-pending-while-paused': 'Recovery words still need to be saved',
  'recovery-words-read-after-relaunch': 'Save your recovery words',
  'empty-profile': 'Device sync',
  'join-invitation': 'Join with an invitation',
  'join-request': 'Join the workspace',
  'welcome-message': 'Send the welcome message',
  invitation: 'Send the invitation',
  'pair-offer': 'Send the pairing offer',
  'pair-request': 'Send the pairing request',
  'pair-challenge': 'Send the pairing challenge',
  'pair-code-on-new-device': 'Compare the codes',
  'pair-code-on-existing-device': 'Compare the codes',
  'pair-approval': 'Send the pairing approval',
  'recovery-information': 'Send the recovery information',
  recover: 'Recover with your words',
  'recovery-request': 'Recover this device',
};

async function pairPages(a, b, take = async () => {}) {
  await press(a, 'Add another device');
  await press(a, 'Make pairing offer');
  await take(a, 'pair-offer');
  await press(b, 'Pair this device');
  await fill(b, 'Pairing offer', await copy(a, 'pairing offer'));
  await fill(b, 'Device name', 'Second device');
  await press(b, 'Make pairing request');
  await take(b, 'pair-request');
  await fill(a, 'Pairing request', await copy(b, 'pairing request'));
  await press(a, 'Make pairing challenge');
  await take(a, 'pair-challenge');
  await fill(b, 'Pairing challenge', await copy(a, 'pairing challenge'));
  await press(b, 'Make pairing answer');
  await take(b, 'pair-code-on-new-device');
  await fill(a, 'Pairing answer', await copy(b, 'pairing answer'));
  await press(a, 'Show comparison code');
  await expect(button(a, 'Approve device')).toBeDisabled();
  const code = (page) => page.getByText('Comparison code', { exact: true }).locator('..').locator('p').last().textContent();
  if ((await code(a)) !== (await code(b))) throw new Error('The two pairing codes differ');
  await take(a, 'pair-code-on-existing-device');
  await a.getByText('The codes match on both devices', { exact: true }).click();
  await press(a, 'Approve device');
  await take(a, 'pair-approval');
  await fill(b, 'Pairing approval', await copy(a, 'pairing approval'));
  await press(b, 'Finish pairing');
  await press(a, 'Done');
}

async function checkDirectConnection(page, fake, take) {
  const local = { id: 'a'.repeat(64), addrs: [{ Ip: '127.0.0.1:30101' }, { Ip: '[::1]:30102' }] };
  const peer = { id: 'b'.repeat(64), addrs: [{ Ip: '127.0.0.1:30103' }] };
  const hosted = { id: local.id, addrs: [{ Relay: 'https://relay.example.invalid/' }] };
  Object.assign(fake.status, { state: 'up_to_date', address: hosted });
  await page.reload();
  await status(page, 'Up to date');
  await expect(button(page, directConnection)).toHaveCount(0);

  Object.assign(fake.status, { state: 'catching_up', address: local });
  await status(page, 'Catching up');
  await press(page, directConnection);
  if (await copy(page, 'this device’s address') !== JSON.stringify(local)) {
    throw new Error('The copy control changed the direct address');
  }
  await expect(button(page, addAddress)).toBeDisabled();
  for (const invalid of ['incomplete address', JSON.stringify(hosted)]) {
    await fill(page, otherAddress, invalid);
    await press(page, addAddress);
    await expect(page.getByRole('alert').filter({ hasText: 'Copy the full address from Device sync' })).toBeVisible();
  }
  if (fake.calls.some(({ action }) => action === 'peer')) throw new Error('An invalid address reached the core');

  await fill(page, otherAddress, JSON.stringify(peer));
  await take(page, 'connect-devices-directly');
  fake.failNext('profile_conflict', 'peer');
  await press(page, addAddress);
  await expect(page.getByRole('region', { name: 'Device sync' }).getByRole('alert')).toHaveText(SYNC_ERRORS.profile_conflict);
  await expect(box(page, otherAddress)).toHaveValue(JSON.stringify(peer));
  await press(page, addAddress);
  await expect(addressSaved(page)).toBeVisible();
  await expect(box(page, otherAddress)).toHaveValue('');
  const sent = fake.calls.filter(({ action }) => action === 'peer');
  if (sent.length !== 2 || sent.some((call) => JSON.stringify(call.address) !== JSON.stringify(peer))) {
    throw new Error('Expected two attempts to register the exact copied address');
  }
  Object.assign(fake.status, { state: 'up_to_date', address: null });
  await status(page, 'Up to date');
  await expect(button(page, directConnection)).toHaveCount(0);
}

async function checkBackupSection(page, core, workspaceId, width) {
  const route = '**/api/backup';
  await page.route(route, (request) => {
    if (request.request().headers().authorization !== `Bearer ${core.token}` ||
        request.request().postDataJSON().action !== 'status') {
      return request.fulfill({ status: 401, json: { error: 'unauthorized' } });
    }
    return request.fulfill({ json: { status: {
      state: 'off', configured: true, canEnable: true, canRestore: false,
      kitPending: false, restartRequired: false, workspaceId, checkpointAt: null,
    } } });
  });
  try {
    await page.reload();
    await status(page, 'Up to date');
    const backup = page.getByRole('region', { name: 'Backup', exact: true });
    await expect(backup.getByText('Backup is off', { exact: true })).toBeVisible();
    await expect(button(backup, 'Turn on backup')).toBeVisible();
    await shot(page, width, 'backup-in-settings', undefined, 'Backup');
  } finally {
    await page.unroute(route);
  }
}

async function checkImportRepair(page, fake, take) {
  const choose = 'Choose original export';
  const heading = page.getByRole('heading', { name: 'Verify the original workspace export', exact: true });
  const alert = page.getByRole('region', { name: 'Device sync', exact: true }).getByRole('alert');
  const installPicker = (selection) => page.evaluate((result) => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: { invoke: async (command, { options } = {}) => {
        if (command !== 'plugin:dialog|open') return;
        if (options?.multiple !== false || options?.directory !== false) throw new Error('Expected a single file picker');
        return result;
      } },
    });
  }, selection);
  const requests = () => fake.calls.filter(({ action }) => action === 'repair_import');

  fake.failNext('import_provenance_required', 'create');
  await press(page, 'Turn on sync');
  await expect(heading).toBeVisible();
  await expect(page.getByText(SYNC_ERRORS.import_provenance_required, { exact: true })).toBeVisible();
  await status(page, 'Off');
  await take(page, 'legacy-import-repair-required');
  await press(page, choose);
  await expect(alert).toContainText('The file picker could not open');
  await take(page, 'legacy-import-picker-unavailable');
  await installPicker(null);
  await press(page, choose);
  await expect(button(page, choose)).toBeEnabled();
  if (requests().length) throw new Error('Cancelling the picker started an import repair');

  await installPicker(ARTIFACTS.originalExportPath);
  const errors = Object.keys(IMPORT_REPAIR_ERRORS).filter((code) => code !== 'import_provenance_required');
  for (const code of [...errors, 'profile_conflict', 'rollout_disabled']) {
    fake.failNext(code, 'repair_import');
    await press(page, choose);
    const expected = code === 'profile_conflict' ? 'Repair the original import before this profile enrolls in device sync.' : SYNC_ERRORS[code];
    await expect(alert).toHaveText(code === 'import_row_unverified' ? `${expected} Row issues (legacy-issue).` : expected);
    await expect(heading).toBeVisible();
    await take(page, `legacy-import-error-${code.replaceAll('_', '-')}`);
  }
  fake.failNext('import_row_unverified', 'repair_import', IMPORT_ATTACHMENT_REFUSAL);
  await press(page, choose);
  await expect(alert).toHaveText(`${IMPORT_ATTACHMENT_REFUSAL.message} Row _storage (legacy-attachment).`);
  await expect(heading).toBeVisible();
  await take(page, 'legacy-import-error-attachment-unverified');

  let finishReply;
  const waitForTest = new Promise((resolve) => { finishReply = resolve; });
  const delayedRepair = async (route) => {
    if (route.request().postDataJSON().action === 'repair_import') await waitForTest;
    await route.fallback();
  };
  await page.route('**/api/sync', delayedRepair);
  try {
    await press(page, choose);
    const verifying = page.getByText('Verifying original export…', { exact: true });
    await expect(verifying).toBeVisible();
    await expect(button(page, choose)).toBeDisabled();
    await take(page, 'legacy-import-verifying', verifying);
    finishReply();
    await expect(page.getByText('Original export verified. Your local edits are unchanged.', { exact: true })).toBeVisible();
    await expect(box(page, 'Device name')).toHaveValue('First device');
    await status(page, 'Off');
    await expect(page.getByText(ARTIFACTS.originalExportPath, { exact: true })).toHaveCount(0);
    const stored = await page.evaluate((path) =>
      [localStorage, sessionStorage].some((storage) => Object.values(storage).some((value) => value.includes(path))),
    ARTIFACTS.originalExportPath);
    if (stored) throw new Error('The original archive path reached browser storage');
    if (requests().some(({ archivePath, workspaceId }) => archivePath !== ARTIFACTS.originalExportPath ||
        workspaceId !== fake.calls.find(({ action }) => action === 'create')?.workspaceId)) {
      throw new Error('The repair used a different archive path or workspace');
    }
    await take(page, 'legacy-import-verified');
  } finally {
    finishReply();
    await page.unroute('**/api/sync', delayedRepair);
  }
}

async function checkAttachmentProgress(page, fake, take) {
  for (const [state, paused, label, pendingFiles, pendingBytes, blockedReason, message, name] of [
    ['catching_up', false, 'Catching up', 3, 2 * 1024 ** 2, null, '3 files still to arrive. 2 MB left to receive.', 'attachments-receiving'],
    ['catching_up', false, 'Catching up', 1, 0, null, '1 file still to arrive. Checking and saving files.', 'attachments-verifying'],
    ['offline_retrying', false, 'Offline, trying again', 1, 1024, 'disk_full', '1 file still to arrive. 1 KB left to receive.', 'attachments-disk-full'],
    ['off', true, 'Paused', 1, 1, null, '1 file still to arrive. 1 byte left to receive.', 'attachments-paused'],
  ]) {
    Object.assign(fake.status, { state, paused, attachments: { pendingFiles, pendingBytes, blockedReason } });
    await page.reload();
    await status(page, label);
    await expect(page.getByText(message, { exact: true })).toBeVisible();
    await expect(page.getByText('This device’s disk is full. Free up space to finish receiving files.', { exact: true }))
      .toHaveCount(blockedReason ? 1 : 0);
    await take(page, name);
  }
  Object.assign(fake.status, {
    state: 'up_to_date', paused: false, attachments: { pendingFiles: 0, pendingBytes: 0, blockedReason: null },
  });
  await page.reload();
  await status(page, 'Up to date');
  await expect(page.getByText(/still to arrive/)).toHaveCount(0);
}

async function checkRelaySettings(page, fake, take) {
  const trigger = 'Relay settings';
  const field = 'Preferred relay on this device';
  const save = 'Save relay';
  const restart = page.getByText('Restart KRNL OS to use this relay.', { exact: true });
  const direct = page.getByText('Direct', { exact: true });
  const relayed = page.getByText('Through relay relay.example.com', { exact: true });
  const defaultHelp = page.getByText('Uses the default relays.', { exact: true });
  const relayUrl = 'https://relay.example.com';

  await press(page, trigger);
  await expect(box(page, field)).toHaveValue('');
  await expect(defaultHelp).toBeVisible();
  await expect(button(page, save)).toBeDisabled();
  await expect(direct).toHaveCount(0);
  await expect(relayed).toHaveCount(0);
  await take(page, 'relay-default', box(page, field));

  fake.status.syncPath = { kind: 'direct' };
  await expect(direct).toBeVisible();
  await take(page, 'relay-path-direct', direct);
  fake.status.syncPath = { kind: 'relay', host: 'relay.example.com' };
  await expect(relayed).toBeVisible();
  await expect(direct).toHaveCount(0);
  await take(page, 'relay-path-relayed', relayed);

  const invalid = 'http://relay.example.com';
  await fill(page, field, invalid);
  await press(page, save);
  const error = page.getByRole('region', { name: 'Device sync' }).getByRole('alert');
  await expect(error).toHaveText(SYNC_ERRORS.invalid_relay_url);
  await expect(box(page, field)).toHaveValue(invalid);
  await take(page, 'relay-invalid', error);

  await fill(page, field, relayUrl);
  await press(page, save);
  await expect(restart).toBeVisible();
  await expect(error).toHaveCount(0);
  await expect(relayed).toBeVisible();
  await page.reload();
  await expect(restart).toBeVisible();
  await press(page, trigger);
  await expect(box(page, field)).toHaveValue(relayUrl);
  await take(page, 'relay-saved-restart', box(page, field));

  await fill(page, field, '');
  await press(page, save);
  await expect(restart).toHaveCount(0);
  await expect(defaultHelp).toBeVisible();
  const writes = fake.calls.filter(({ action }) => action === 'set_relay').map(({ relayUrl }) => relayUrl);
  if (JSON.stringify(writes) !== JSON.stringify([invalid, relayUrl, null])) {
    throw new Error('Relay Settings sent an unexpected save or clear request');
  }
  const stored = await page.evaluate((value) => [localStorage, sessionStorage].some((storage) =>
    Object.values(storage).some((entry) => entry.includes(value))), relayUrl);
  if (stored) throw new Error('The preferred relay reached browser storage');
  await take(page, 'relay-cleared', box(page, field));
  fake.status.syncPath = null;
  await page.reload();
  await status(page, 'Up to date');
}

async function screenshots(browser, aCore, bCore, workspaceId) {
  const ownerUrl = aCore.url + `/w/${workspaceId}/settings`;
  for (const width of [1280, 390]) {
    const a = await tab(browser, aCore, width);
    const b = await tab(browser, bCore, width);
    const pageErrors = [];
    for (const page of [a, b]) page.on('pageerror', (err) => pageErrors.push(err.name));
    const take = async (page, name, focus) => {
      const heading = screenContents[name];
      if (heading) await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
      await shot(page, width, name, undefined, 'Device sync', focus);
    };
    const left = fakeSync({ rolloutEnabled: false }, true, workspaceId);
    const right = fakeSync({}, false, workspaceId);
    try {
      await mock(a, left, aCore);
      const accountReads = await mock(b, right, bCore);
      await a.goto(aCore.url + `/w/${workspaceId}/inbox`);
      await expect(a.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
      if (left.calls.length) throw new Error('Sync was consulted outside Settings');
      await a.goto(ownerUrl);
      await expect(a.getByRole('heading', { name: 'Your name', exact: true })).toBeVisible();
      await expect.poll(() => left.calls.length).toBe(1);
      await expect(a.getByRole('heading', { name: 'Device sync', exact: true })).toHaveCount(0);
      await take(a, 'rollout-disabled');
      left.status.rolloutEnabled = true;
      await a.reload();
      await status(a, 'Off');
      await take(a, 'off');
      await press(a, 'Turn on device sync');
      await expect(a.getByText(/Quit and reopen KRNL OS/)).toBeVisible();
      await take(a, 'restart-required');
      left.status.restartRequired = false;
      await a.reload();
      await press(a, 'Turn on device sync');
      await take(a, 'create');
      await fill(a, 'Device name', 'First device');
      const createAlert = a.getByRole('region', { name: 'Device sync', exact: true }).getByRole('alert');
      for (const code of Object.keys(SOURCE_ENROLLMENT_ERRORS)) {
        left.failNext(code, 'create', { message: SYNC_ERRORS[code] });
        await press(a, 'Turn on sync');
        await expect(createAlert).toHaveText(SYNC_ERRORS[code]);
        await expect(button(a, 'Turn on sync')).toBeEnabled();
        await expect(box(a, 'Device name')).toHaveValue('First device');
        await status(a, 'Off');
        await take(a, `error-${code.replaceAll('_', '-')}`, createAlert);
      }
      await checkImportRepair(a, left, take);
      await press(a, 'Turn on sync');
      await take(a, 'save-recovery-words');
      await a.reload();
      await take(a, 'recovery-words-pending-after-relaunch');
      await expect(a.getByRole('button', { name: 'Copy recovery words', exact: true })).toHaveCount(0);
      if (left.calls.some(({ action }) => action === 'read_pending_words')) throw new Error('Words read before asking');
      Object.assign(left.status, { paused: true, state: 'off' });
      await a.reload();
      await status(a, 'Paused');
      await take(a, 'recovery-words-pending-while-paused');
      await press(a, 'Show recovery words');
      await take(a, 'recovery-words-read-after-relaunch');
      await copy(a, 'recovery words');
      await press(a, 'I’ve saved my recovery words');
      await expect.poll(() => left.status.recoveryWordsPending).toBe(false);
      Object.assign(left.status, { paused: false, state: 'catching_up' });
      await status(a, 'Catching up');
      await take(a, 'catching-up');

      for (const [state, label] of [
        ['starting', 'Starting'], ['offline_retrying', 'Offline, trying again'],
        ['upgrade_required', 'This app needs an update'], ['up_to_date', 'Up to date'],
      ]) {
        left.status.state = state;
        await a.reload();
        await status(a, label);
        await take(a, state.replaceAll('_', '-'));
      }

      for (const [state, paused, label] of [['up_to_date', false, 'Up to date'], ['off', true, 'Paused']]) {
        Object.assign(left.status, { state, paused, workspaceId: 'different-workspace' });
        await a.reload();
        await status(a, label);
        await expect(a.getByText(SYNC_ERRORS.workspace_already_enrolled, { exact: true })).toBeVisible();
        await expect(button(a, 'Turn on device sync')).toHaveCount(0);
        await expect(button(a, 'Leave device sync')).toHaveCount(0);
        await take(a, paused ? 'different-workspace-paused' : 'different-workspace-active');
      }
      Object.assign(left.status, { state: 'up_to_date', paused: false, workspaceId });
      await a.reload();
      await status(a, 'Up to date');

      await checkAttachmentProgress(a, left, take);
      await checkRelaySettings(a, left, take);
      await checkBackupSection(a, aCore, workspaceId, width);
      await checkDirectConnection(a, left, take);
      await press(a, 'Invite a person');
      const inviteErrors = Object.keys(HTTP_ERRORS).filter((code) => !(code in IMPORT_REPAIR_ERRORS) && !(code in ENROLLMENT_ERRORS) &&
        !(code in SOURCE_ENROLLMENT_ERRORS) && code !== 'invalid_relay_url' &&
        (!(code in ADMISSION_ERRORS) || code === 'admission_authority_required' || code === 'invitation_role_forbidden'));
      for (const code of inviteErrors) {
        left.failNext(code, 'invite');
        await press(a, 'Make invitation');
        await expect(a.getByRole('region', { name: 'Device sync' }).getByRole('alert')).toHaveText(SYNC_ERRORS[code]);
        await take(a, `error-${code.replaceAll('_', '-')}`);
      }
      await press(a, 'Make invitation');
      await take(a, 'invitation');
      await settingsFromWelcome(b, bCore);
      await take(b, 'empty-profile');
      await press(b, 'Join with an invitation');
      await take(b, 'join-invitation');
      await fill(b, 'Invitation', await copy(a, 'invitation'));
      await fill(b, 'Your name', 'New person');
      await fill(b, 'Device name', 'New person’s device');
      await press(b, 'Make join request');
      await press(b, 'I’ve saved my recovery words');
      await take(b, 'join-request');
      const request = await copy(b, 'join request');
      await fill(a, 'Join request', request);
      for (const code of Object.keys(ADMISSION_ERRORS).filter((code) => !inviteErrors.includes(code))) {
        left.failNext(code, 'accept');
        await press(a, 'Make welcome message');
        await expect(a.getByRole('region', { name: 'Device sync' }).getByRole('alert')).toHaveText(SYNC_ERRORS[code]);
        await take(a, `error-${code.replaceAll('_', '-')}`);
      }
      await press(a, 'Make welcome message');
      await take(a, 'welcome-message');
      const welcome = await copy(a, 'welcome message');
      const retry = a.waitForResponse((response) => response.url().endsWith('/api/sync') && response.ok() &&
        response.request().postDataJSON().request === request);
      await press(a, 'Get the same welcome message');
      await retry;
      if (await copy(a, 'welcome message') !== welcome) throw new Error('The same request gave a different welcome');
      await take(a, 'welcome-message-retried');
      await fill(b, 'Welcome message', await copy(a, 'welcome message'));
      await press(b, 'Join workspace');
      await status(b, 'Catching up');
      await take(b, 'join-catching-up');
      right.status.state = 'up_to_date';
      await expect.poll(accountReads).toBeGreaterThan(0);
      await status(b, 'Catching up');
      await take(b, 'join-awaiting-signed-account');
      right.status.state = 'catching_up';
      right.status.attachments = { pendingFiles: 1, pendingBytes: 0, blockedReason: null };
      await expect(b.getByText('1 file still to arrive. Checking and saving files.', { exact: true })).toBeVisible();
      right.user = { _id: 'signed-user', name: 'New person' };
      await expect(b.getByText('Signed in as New person.', { exact: true })).toBeVisible({ timeout: 10_000 });
      await status(b, 'Catching up');
      await expect(b.getByRole('link', { name: 'Open workspace' })).toHaveCount(0);
      await take(b, 'join-signed-in-files-pending');
      right.status.state = 'up_to_date';
      right.status.attachments = { pendingFiles: 0, pendingBytes: 0, blockedReason: null };
      await status(b, 'Up to date');
      await expect(b.getByText('Signed in as New person.', { exact: true })).toBeVisible();
      await take(b, 'join-signed-in');
      await press(a, 'Done');

      Object.assign(right.status, { state: 'off', workspaceId: null });
      await b.reload();
      await pairPages(a, b, take);
      await status(b, 'Catching up');

      Object.assign(right.status, { state: 'off', workspaceId: null });
      await b.reload();
      await press(a, 'Help recover a device');
      await press(a, 'Get recovery information');
      await take(a, 'recovery-information');
      await press(b, 'Recover with your words');
      await take(b, 'recover');
      await fill(b, 'Workspace recovery information', await copy(a, 'workspace recovery information'));
      await fill(b, 'Your recovery words', ARTIFACTS.recoveryWords);
      await fill(b, 'Device name', 'Recovered device');
      await press(b, 'Make recovery request');
      await take(b, 'recovery-request');
      await fill(a, 'Recovery request', await copy(b, 'recovery request'));
      await press(a, 'Make welcome message');
      await fill(b, 'Welcome message', await copy(a, 'welcome message'));
      await press(b, 'Finish recovery');
      await status(b, 'Catching up');
      await press(a, 'Done');

      await press(a, 'Pause sync');
      await status(a, 'Paused');
      await take(a, 'paused');
      await press(a, 'Resume sync');
      await status(a, 'Up to date');
      await press(a, 'Leave device sync');
      const confirm = a.getByRole('alertdialog', { name: 'Leave device sync?' });
      await expect(confirm).toBeVisible();
      await take(a, 'confirm-leave');
      await press(confirm, 'Leave device sync');
      await status(a, 'Removed from the workspace');
      await take(a, 'removed');
      await a.reload();
      await status(a, 'Removed from the workspace');
      await expect(a.getByText(SYNC_ERRORS.profile_left, { exact: true })).toBeVisible();
      await expect(button(a, 'Turn on device sync')).toHaveCount(0);
      await take(a, 'removed-after-relaunch');
      if (pageErrors.length) throw new Error(`${width}px unexpected page errors: ${pageErrors.join(', ')}`);
      console.log(`PASS: ${width}px Settings journey and layout bounds`);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  }
}

async function enroll(page, profile, route, action) {
  await press(page, action);
  await expect(page.getByText(/Quit and reopen KRNL OS/)).toBeVisible();
  await profile.stop();
  await profile.start();
  await page.goto(profile.url + route);
  await status(page, 'Off');
  await press(page, action);
}

const read = (profile) => profile.request('/api/sync', { action: 'status' }).then((reply) => reply.status);
const ownerSettings = (workspaceId) => `/w/${workspaceId}/settings`;
const memberName = 'New Member';

async function enableSource(page, profile, workspaceId) {
  const route = ownerSettings(workspaceId);
  await page.goto(profile.url + route);
  await enroll(page, profile, route, 'Turn on device sync');
  await fill(page, 'Device name', 'First device');
  await press(page, 'Turn on sync');
  await expect(page.getByRole('heading', { name: 'Save your recovery words' })).toBeVisible();
  if (!(await read(profile)).recoveryWordsPending) throw new Error('The core omitted the pending recovery words flag');
  await profile.stop();
  await profile.start();
  await page.goto(profile.url + route);
  await expect(button(page, 'Show recovery words')).toBeVisible();
  await expect(button(page, 'Copy recovery words')).toHaveCount(0);
  await press(page, 'Show recovery words');
  const words = await copy(page, 'recovery words');
  if (words.split(/\s+/).length !== 24) throw new Error('Expected 24 recovery words from the core');
  await press(page, 'I’ve saved my recovery words');
  await expect.poll(async () => (await read(profile)).recoveryWordsPending).toBe(false);
  await status(page, 'Up to date');
}

async function exchangeAddresses(pages) {
  const addresses = new Map();
  for (const page of pages) {
    await expect(button(page, directConnection)).toBeVisible({ timeout: 30_000 });
    await press(page, directConnection);
    addresses.set(page, await copy(page, 'this device’s address'));
  }
  for (const page of pages) {
    for (const [peer, address] of addresses) {
      if (peer === page) continue;
      await fill(page, otherAddress, address);
      // An existing member can need a round to learn about a newly paired device.
      await expect(async () => {
        await press(page, addAddress);
        await expect(addressSaved(page)).toBeVisible({ timeout: 2000 });
      }).toPass({ timeout: 20_000 });
    }
    await press(page, directConnection);
  }
}

async function failure(phase, error, devices) {
  // Playwright exceptions can include pasted values and the page snapshot. Only log the phase
  // and the redacted HTTP exchanges, never the exception message or the core's raw output.
  console.log(`FAIL: ${phase} (${error.name})`);
  for (const [name, profile] of devices) {
    const result = await read(profile).catch(() => null);
    console.log(JSON.stringify({ device: name, route: '/api/sync', call: { action: 'status' },
      http: result ? 200 : null, answer: { status: result ? publicStatus(result) : null }, retries: [...profile.retries] }));
    for (const reply of profile.replies) console.log(reply);
  }
  process.exitCode = 2;
}

async function createIssue(page, profile, workspaceId, projectId, title) {
  const route = `/w/${workspaceId}/p/${projectId}/issues`;
  await page.goto(profile.url + route);
  await page.getByRole('button', { name: /New issue/ }).first().click();
  const input = page.getByPlaceholder('Issue title');
  await input.fill(title);
  await input.press('Enter');
  await expect(page.getByText(title, { exact: true }).first()).toBeVisible();
  return route;
}

const issueIdByTitle = async (profile, projectId, title) => (await rpc(profile, 'query', 'issues:list', { projectId }))?.rows
  .find(({ issue }) => issue.title === title)?.issue._id;

async function distinctMember(a, b, aCore, bCore, workspaceId, projectId) {
  let phase = 'turn on sync and read pending words after relaunch';
  try {
    await enableSource(a, aCore, workspaceId);
    console.log('PASS: opt-in, core relaunch, explicit pending-word read and acknowledgement');

    phase = 'create invitation and receiving join request';
    await press(a, 'Invite a person');
    await press(a, 'Make invitation');
    const invitation = await copy(a, 'invitation');
    await settingsFromWelcome(b, bCore);
    await enroll(b, bCore, '/settings', 'Join with an invitation');
    await fill(b, 'Invitation', invitation);
    await fill(b, 'Your name', memberName);
    await fill(b, 'Device name', 'Second device');
    await press(b, 'Make join request');
    await press(b, 'I’ve saved my recovery words');
    const request = await copy(b, 'join request');

    phase = 'issuer accepts and retries the same signed request';
    await fill(a, 'Join request', request);
    await press(a, 'Make welcome message');
    const welcome = await copy(a, 'welcome message');
    const retry = a.waitForResponse((response) => response.url().endsWith('/api/sync') && response.ok() &&
      response.request().postDataJSON().request === request);
    await press(a, 'Get the same welcome message');
    await retry;
    if (await copy(a, 'welcome message') !== welcome) throw new Error('Replaying the signed request changed the welcome');
    console.log('PASS: issuer admitted the signed request and an identical retry returned the same welcome');

    phase = 'receiving device installs the welcome';
    await fill(b, 'Welcome message', welcome);
    await press(b, 'Join workspace');
    await status(b, 'Catching up');
    await press(a, 'Done');
    phase = 'register signed loopback peer addresses';
    await exchangeAddresses([a, b]);
    console.log('PASS: both signed members registered the other device’s direct address through Settings');
    phase = 'both members catch up after peer registration';
    await Promise.all([status(a, 'Up to date'), status(b, 'Up to date')]);
    phase = 'verify the new member’s signed sign-in';
    await expect(b.getByText(`Signed in as ${memberName}.`, { exact: true })).toBeVisible();
    const [owner, member] = await Promise.all([rpc(aCore, 'query', 'users:me', {}), rpc(bCore, 'query', 'users:me', {})]);
    const [left, right] = await Promise.all([read(aCore), read(bCore)]);
    if (!owner?._id || !member?._id || owner._id === member._id || member._id !== right.userId ||
        !left.personId || !right.personId || left.personId === right.personId || member.name !== memberName) {
      throw new Error('The activated app user is not the newly invited person');
    }
    await shot(b, 1280, 'real-distinct-member-signed-in', 'Up to date');
    console.log('PASS: both devices caught up and B signed in with a distinct signed person and app user');

    phase = 'issue from A appears on B';
    const title = 'Change from the first device';
    const issuePage = await createIssue(a, aCore, workspaceId, projectId, title);
    const findIssue = () => issueIdByTitle(bCore, projectId, title);
    await expect.poll(findIssue, { timeout: 40_000 }).toBeTruthy();
    const issueRoute = `${issuePage}/${await findIssue()}`;
    await b.goto(bCore.url + issueRoute);
    await expect(b.getByText(title, { exact: true }).first()).toBeVisible();

    phase = 'comment from B appears on A under B’s name';
    const activity = (page) => page.getByRole('region', { name: 'Activity' });
    const composer = activity(b).getByRole('textbox', { name: 'Leave a comment. @mention a person or an agent' });
    const comment = 'New member reply from the second device';
    await composer.fill(comment);
    await press(activity(b), 'Send');
    await expect(activity(b).getByText(comment, { exact: true })).toBeVisible();
    await expect.poll(async () => {
      const { page } = await rpc(aCore, 'query', 'issues:activity', {
        issueId: await findIssue(), paginationOpts: { cursor: null, numItems: 20 },
      });
      return page.some(({ entry, author }) => entry.body === comment && author?.name === memberName);
    }, { timeout: 45_000 }).toBe(true);
    await a.goto(aCore.url + issueRoute);
    const row = activity(a).getByRole('listitem').filter({ hasText: comment });
    await expect(row.getByText(memberName, { exact: true })).toBeVisible();
    await a.screenshot({ path: path.join(values.out, '1280-real-comment-from-b.png'), animations: 'disabled' });
    console.log('PASS: A’s browser-created issue appeared on B and B’s browser-authored comment appeared on A under New Member');
    return true;
  } catch (error) {
    await failure(phase, error, [['A', aCore], ['B', bCore]]);
    return false;
  }
}

async function samePersonPairing(browser, a, aCore, workspaceId, projectId, joined) {
  const pairCore = core('paired-receiving');
  let c;
  let phase = 'start fresh same-person pairing profile';
  try {
    await pairCore.start();
    c = await tab(browser, pairCore, 1280);
    await a.goto(aCore.url + ownerSettings(workspaceId));
    await status(a, 'Up to date');
    await settingsFromWelcome(c, pairCore);
    await enroll(c, pairCore, '/settings', 'Pair this device');
    await press(c, 'Cancel');
    phase = 'pair the device and compare codes';
    await pairPages(a, c);
    phase = 'same-person pair catch-up';
    if (joined) await joined.page.goto(joined.core.url + '/settings');
    await exchangeAddresses([a, c, ...(joined ? [joined.page] : [])]);
    await Promise.all([status(a, 'Up to date'), status(c, 'Up to date')]);
    const [left, right] = await Promise.all([read(aCore), read(pairCore)]);
    if (!left.personId || left.personId !== right.personId || !left.userId || left.userId !== right.userId) {
      throw new Error('Pairing changed the signed person or app user');
    }
    await Promise.all([
      shot(a, 1280, 'real-a-up-to-date', 'Up to date'),
      shot(c, 1280, 'real-paired-device-up-to-date', 'Up to date'),
    ]);
    console.log('PASS: same-person pairing matched codes, caught up and retained A’s signed person and app user');
    phase = 'issue from the paired source appears on the paired device';
    const title = 'Change for the paired device';
    const route = await createIssue(a, aCore, workspaceId, projectId, title);
    await expect.poll(() => issueIdByTitle(pairCore, projectId, title), { timeout: 45_000 }).toBeTruthy();
    await c.goto(pairCore.url + route);
    await expect(c.getByText(title, { exact: true }).first()).toBeVisible();
    console.log('PASS: the paired device showed a new issue from A');
    phase = 'turn off sync on the paired device';
    await leave(c, pairCore, 'paired device');
  } catch (error) {
    const devices = [['pairing source', aCore], ['paired device', pairCore]];
    if (joined) devices.push(['invited member', joined.core]);
    await failure(phase, error, devices);
  } finally {
    await Promise.all([c?.close(), pairCore.stop()]);
  }
}

async function leave(page, profile, name) {
  await page.goto(profile.url + '/settings');
  await press(page, 'Leave device sync');
  const dialog = page.getByRole('alertdialog', { name: 'Leave device sync?' });
  await press(dialog, 'Leave device sync');
  await status(page, 'Removed from the workspace');
  await profile.stop();
  await profile.start();
  await page.reload();
  await status(page, 'Removed from the workspace');
  await expect.poll(() => read(profile)).toMatchObject({ state: 'removed', address: null });
  console.log(`PASS: ${name} turned off sync through Settings and stayed removed after relaunch`);
}

async function leaveIfEnrolled(page, profile, name) {
  try {
    const current = await read(profile);
    if (current.workspaceId && current.state !== 'removed') await leave(page, profile, name);
  } catch (error) {
    await failure(`turn off sync on ${name}`, error, [[name, profile]]);
  }
}

async function seed(profile) {
  await rpc(profile, 'mutation', 'users:ensure', { name: 'Sync Owner' });
  const workspaceId = await rpc(profile, 'mutation', 'workspaces:create', { name: 'Studio workspace' });
  const projectId = await rpc(profile, 'mutation', 'projects:create', { workspaceId, name: 'Follow-ups' });
  return { workspaceId, projectId };
}

async function checkRolloutOff(browser) {
  const profile = core('rollout-off', { rollout: false });
  let page;
  let phase = 'start an isolated core with rollout unset';
  try {
    await profile.start();
    const { workspaceId } = await seed(profile);
    phase = 'check authenticated rollout-off replies';
    const status = await read(profile);
    expect(status).toMatchObject({ state: 'off', optedIn: false, rolloutEnabled: false, address: null, restartRequired: false });
    expect(await profile.requestReply('/api/sync', { action: 'opt_in' })).toEqual({
      http: 403, reply: { error: 'rollout_disabled' },
    });
    const { status: backup } = await profile.request('/api/backup', { action: 'status' });
    expect(backup).toMatchObject({ configured: false, canEnable: false, canRestore: false, state: 'off' });

    phase = 'open real Settings with rollout off';
    page = await tab(browser, profile, 1280);
    let externalRequests = 0;
    const backupActions = [];
    await page.route('**/*', (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== profile.url) {
        externalRequests++;
        return route.abort();
      }
      if (url.pathname === '/api/backup') backupActions.push(request.postDataJSON()?.action);
      return route.continue();
    });
    page.on('websocket', (socket) => {
      if (new URL(socket.url()).host !== new URL(profile.url).host) externalRequests++;
    });
    const settingsRead = page.waitForResponse((response) => response.url() === profile.url + '/api/sync' &&
      response.request().postDataJSON()?.action === 'status');
    await page.goto(profile.url + ownerSettings(workspaceId));
    await expect(page.getByRole('heading', { name: 'Your name', exact: true })).toBeVisible();
    expect((await settingsRead).status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Device sync', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Backup', exact: true })).toHaveCount(0);
    expect(backupActions.every((action) => action === 'status')).toBe(true);
    expect(externalRequests).toBe(0);

    phase = 'inspect the rollout-off core’s network sockets';
    const lsof = (args) => execFileSync('lsof', ['-nP', '-a', '-p', String(profile.pid), ...args], { encoding: 'utf8' });
    const apiPort = new URL(profile.url).host;
    const listeners = lsof(['-iTCP', '-sTCP:LISTEN', '-Fn']).split('\n')
      .filter((line) => line.startsWith('n')).map((line) => line.slice(1));
    expect(listeners).toEqual([apiPort]);
    const sockets = lsof(['-i', '-FPn']).split('\n');
    expect(sockets.filter((line) => line.startsWith('P')).every((line) => line === 'PTCP')).toBe(true);
    expect(sockets.filter((line) => line.startsWith('n')).every((line) =>
      line === `n${apiPort}` || line.startsWith(`n${apiPort}->127.0.0.1:`),
    )).toBe(true);
    console.log('PASS: rollout unset returned authenticated 403 rollout_disabled on opt_in, hid Settings sync and Backup, and exposed only the loopback API listener');
  } catch (error) {
    await failure(phase, error, [['rollout off', profile]]);
  } finally {
    await Promise.all([page?.close(), profile.stop()]);
  }
}

async function checkRealRelaySettings(browser, source, receiver, workspaceId) {
  let page;
  let phase = 'read native relay settings before opting in';
  try {
    const saved = await read(source);
    page = await tab(browser, source, 390);
    const route = source.url + ownerSettings(workspaceId);
    const field = 'Preferred relay on this device';
    const restart = page.getByText('Restart KRNL OS to use this relay.', { exact: true });
    await page.goto(route);
    await status(page, 'Off');
    if (saved.relayUrl === undefined) {
      await expect(button(page, 'Relay settings')).toHaveCount(0);
      await expect(box(page, field)).toHaveCount(0);
      console.log('PASS: the core omitted relay status and Settings hid the relay controls');
      return;
    }
    expect(saved).toMatchObject({ optedIn: false, relayUrl: null, relayRestartRequired: false, syncPath: null });
    await press(page, 'Relay settings');
    await expect(box(page, field)).toHaveValue('');

    phase = 'receive the native invalid relay URL refusal';
    await fill(page, field, 'http://relay.example.invalid');
    const refusal = page.waitForResponse((response) => response.url() === source.url + '/api/sync' &&
      response.request().postDataJSON()?.action === 'set_relay');
    await press(page, 'Save relay');
    const response = await refusal;
    expect(response.status()).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_relay_url' });
    await expect(page.getByRole('region', { name: 'Device sync' }).getByRole('alert')).toHaveText(SYNC_ERRORS.invalid_relay_url);
    expect((await read(source)).relayUrl).toBe(null);

    phase = 'save a per-device relay and reopen the same native profile';
    const relayUrl = 'https://relay.example.invalid';
    await fill(page, field, relayUrl);
    await press(page, 'Save relay');
    await expect(restart).toBeVisible();
    const checkSaved = async (restartRequired) => {
      const relay = await read(source);
      expect(relay).toMatchObject({ optedIn: false, relayRestartRequired: restartRequired, syncPath: null });
      expect(new URL(relay.relayUrl).origin).toBe(relayUrl);
    };
    await checkSaved(true);
    expect((await read(receiver)).relayUrl).toBe(null);
    await source.stop();
    await source.start();
    await checkSaved(false);
    await page.goto(route);
    await press(page, 'Relay settings');
    expect(new URL(await box(page, field).inputValue()).origin).toBe(relayUrl);
    await expect(restart).toHaveCount(0);

    phase = 'restore default relays on the native profile';
    await fill(page, field, '');
    await press(page, 'Save relay');
    await expect(restart).toBeVisible();
    expect(await read(source)).toMatchObject({ optedIn: false, relayUrl: null, relayRestartRequired: true, syncPath: null });
    await source.stop();
    await source.start();
    expect(await read(source)).toMatchObject({ optedIn: false, relayUrl: null, relayRestartRequired: false, syncPath: null });
    console.log('PASS: native Settings rejected an invalid relay, persisted a per-device preference, and restored the defaults after restart');
  } catch (error) {
    await failure(phase, error, [['relay source', source], ['relay receiver', receiver]]);
  } finally {
    await page?.close();
  }
}

async function checkMemberRemovalCopy(browser, source, workspaceId) {
  for (const width of [1280, 390]) {
    const page = await tab(browser, source, width);
    try {
      await page.goto(source.url + ownerSettings(workspaceId) + '/members');
      await press(page, `Edit access for ${memberName}`);
      await press(page, 'Remove from workspace');
      const confirmation = page.getByRole('alertdialog', { name: `Remove ${memberName} from Studio workspace?` });
      const explanation = confirmation.getByText(/They’ll need a new invitation to rejoin\./);
      await expect(explanation).toBeVisible();
      await expect(explanation).toBeInViewport();
      await page.screenshot({ path: path.join(values.out, `${width}-real-remove-member-copy.png`), animations: 'disabled' });
      console.log(`PASS: ${width}px removal confirmation explains that rejoining needs a new invitation`);
    } catch (error) {
      await failure(`verify ${width}px signed member removal wording`, error, [['A', source]]);
    } finally {
      await page.close();
    }
  }
}

async function real(browser, aCore, bCore, workspaceId, projectId) {
  await checkRolloutOff(browser);
  await checkRealRelaySettings(browser, aCore, bCore, workspaceId);
  const a = await tab(browser, aCore, 1280);
  const b = await tab(browser, bCore, 1280);
  try {
    const admitted = await distinctMember(a, b, aCore, bCore, workspaceId, projectId);
    if (admitted) {
      await checkMemberRemovalCopy(browser, aCore, workspaceId);
      await samePersonPairing(browser, a, aCore, workspaceId, projectId, { page: b, core: bCore });
    }
    await leaveIfEnrolled(b, bCore, 'B');
    await leaveIfEnrolled(a, aCore, 'A');
    if (admitted) {
      return;
    }

    // A failed admission can already have reserved a member and a peer on A. Test pairing on an
    // independent source, with fresh local state, so the failed admission cannot block this check.
    await Promise.all([a.close(), b.close(), aCore.stop(), bCore.stop()]);
    const source = core('pair-only-source');
    let page;
    try {
      await source.start();
      const { workspaceId: pairWorkspace, projectId: pairProject } = await seed(source);
      page = await tab(browser, source, 1280);
      await enableSource(page, source, pairWorkspace);
      await samePersonPairing(browser, page, source, pairWorkspace, pairProject);
      await leaveIfEnrolled(page, source, 'independent pairing source');
    } catch (error) {
      await failure('prepare an independent pairing source', error, [['pairing source', source]]);
    } finally {
      await Promise.all([page?.close(), source.stop()]);
    }
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
}

const a = core('source');
const b = core('receiving');
let browser;
try {
  await Promise.all([a.start(), b.start()]);
  const { workspaceId, projectId } = await seed(a);
  browser = await chromium.launch({ headless: true });
  await (values.real ? real : screenshots)(browser, a, b, workspaceId, projectId);
} finally {
  await Promise.all([browser?.close(), a.stop(), b.stop()]);
}
