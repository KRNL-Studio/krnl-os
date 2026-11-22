// Headless Settings journey. --screenshots stubs only the sync controls; --real uses the cores as supplied.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { chromium, expect } from '@playwright/test';
import { ARTIFACTS, fakeSync, HTTP_ERRORS, TEST_TOKEN } from '../tests/helpers/sync-control.ts';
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
const status = (page, name) => expect(page.getByRole('region', { name: 'Device sync' }).getByText(name, { exact: true }))
  .toBeVisible({ timeout: 45_000 });

function core(name) {
  const folder = path.join(dir, name);
  const key = randomBytes(32).toString('hex');
  const root = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  let process;
  let url;
  let port = '0';
  const retries = new Set();
  return {
    get url() { return url; },
    token,
    retries,
    async start() {
      await mkdir(folder, { recursive: true });
      process = spawn(values.core, [
        '--db', path.join(folder, 'local.db'), '--key-hex', key, '--device-root-hex', root,
        '--sync-loopback', '--port', port, '--ui', values.ui, '--token', token, '--name', name,
      ], {
        cwd: folder,
        env: { PATH: '/usr/bin:/bin', HOME: folder, TMPDIR: folder, KRNL_SYNC_ROLLOUT: '1', RUST_LOG: 'krnl_api::sync_control=debug' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stderr = createInterface({ input: process.stderr });
      stderr.on('line', (line) => {
        // Report only known diagnostic categories. Never save the core's raw stderr.
        if (!line.includes('sync round will retry')) return;
        const categories = ['missing direct endpoint', 'could not connect', 'timed out', 'connection closed', 'permission denied', 'signed peer'];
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
      const response = await fetch(url + route, {
        method: 'POST', cache: 'no-store',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`${name}: ${route} refused a request (${response.status})`);
      return response.json();
    },
  };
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
}

async function settingsFromWelcome(page, profile) {
  await page.goto(profile.url + '/welcome');
  await expect(button(page, 'Create workspace')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('krnl:open-settings')));
  await expect(page).toHaveURL(profile.url + '/settings');
  await expect(page.getByRole('heading', { name: 'Device sync', exact: true })).toBeVisible();
}

async function shot(page, width, name, requiredStatus) {
  const heading = page.getByRole('heading', { name: 'Device sync', exact: true });
  const region = page.getByRole('region', { name: 'Device sync' });
  if (await heading.count()) {
    await region.evaluate((node) => node.scrollIntoView({ block: 'center' }));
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
  const dialog = page.getByRole('alertdialog');
  if (await dialog.count()) {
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

async function screenshots(browser, aCore, bCore, workspaceId) {
  const ownerUrl = aCore.url + `/w/${workspaceId}/settings`;
  for (const width of [1280, 390]) {
    const a = await tab(browser, aCore, width);
    const b = await tab(browser, bCore, width);
    const pageErrors = [];
    for (const page of [a, b]) page.on('pageerror', (err) => pageErrors.push(err.name));
    const take = async (page, name) => {
      const heading = screenContents[name];
      if (heading) await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
      await shot(page, width, name);
    };
    const left = fakeSync({ rolloutEnabled: false }, true, workspaceId);
    const right = fakeSync({}, false, workspaceId);
    try {
      await mock(a, left, aCore);
      await mock(b, right, bCore);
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
      await press(a, 'Turn on sync');
      await take(a, 'save-recovery-words');
      await copy(a, 'recovery words');
      await press(a, 'I’ve saved my recovery words');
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

      await press(a, 'Invite a person');
      for (const code of Object.keys(HTTP_ERRORS)) {
        left.failNext(code);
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
      await fill(a, 'Join request', await copy(b, 'join request'));
      await press(a, 'Make welcome message');
      await take(a, 'welcome-message');
      await fill(b, 'Welcome message', await copy(a, 'welcome message'));
      await press(b, 'Join workspace');
      await status(b, 'Catching up');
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

async function real(browser, aCore, bCore, workspaceId, projectId) {
  const a = await tab(browser, aCore, 1280);
  let b = await tab(browser, bCore, 1280);
  let receiving = bCore;
  const ownerRoute = `/w/${workspaceId}/settings`;
  let phase = 'opt in and create';
  try {
    await a.goto(aCore.url + ownerRoute);
    await enroll(a, aCore, ownerRoute, 'Turn on device sync');
    await fill(a, 'Device name', 'First device');
    await press(a, 'Turn on sync');
    const words = await copy(a, 'recovery words');
    if (words.split(/\s+/).length !== 24) throw new Error('Expected 24 recovery words from the core');
    await press(a, 'I’ve saved my recovery words');
    await status(a, 'Up to date');
    console.log('PASS: native browser opt-in, relaunch, workspace creation and word acknowledgement');

    phase = 'member invitation';
    await press(a, 'Invite a person');
    await press(a, 'Make invitation');
    const invitation = await copy(a, 'invitation');
    await settingsFromWelcome(b, bCore);
    await enroll(b, bCore, '/settings', 'Join with an invitation');
    await fill(b, 'Invitation', invitation);
    await fill(b, 'Your name', 'New person');
    await fill(b, 'Device name', 'Second device');
    await press(b, 'Make join request');
    await press(b, 'I’ve saved my recovery words');
    await fill(a, 'Join request', await copy(b, 'join request'));
    await press(a, 'Make welcome message');
    const refusal = a.getByText('This workspace cannot add a new person with device sync yet.', { exact: true });
    const welcome = button(a, 'Copy welcome message');
    await expect(refusal.or(welcome)).toBeVisible();
    const invited = await welcome.isVisible();
    if (invited) {
      await fill(b, 'Welcome message', await copy(a, 'welcome message'));
      await press(b, 'Join workspace');
      await press(a, 'Done');
      console.log('PASS: the invited person completed browser admission');
    } else {
      console.log('BLOCKED: the real inviter returned principal_unavailable after the receiving browser made its join request');
      phase = 'same-person pairing';
      await press(a, 'Cancel');
      await b.close();
      await bCore.stop();
      receiving = core('paired-receiving');
      await receiving.start();
      b = await tab(browser, receiving, 1280);
      await settingsFromWelcome(b, receiving);
      await enroll(b, receiving, '/settings', 'Pair this device');
      await press(b, 'Cancel');
      await pairPages(a, b);
      console.log('PASS: the same-person browser pairing completed with matching codes');
    }

    phase = 'loopback address exchange and catch-up';
    const read = (core) => core.request('/api/sync', { action: 'status' }).then((reply) => reply.status);
    for (const [profile, peer] of [[aCore, receiving], [receiving, aCore]]) {
      await expect.poll(async () => !!(await read(peer)).address, { timeout: 30_000 }).toBe(true);
      await profile.request('/api/sync', { action: 'peer', address: (await read(peer)).address });
    }
    await Promise.all([status(a, 'Up to date'), status(b, 'Up to date')]);
    const [left, right] = await Promise.all([read(aCore), read(receiving)]);
    if (!left.personId || !right.personId || (left.personId === right.personId) === invited) {
      throw new Error('The activated identity did not match the type of admission');
    }
    const issuePage = `/w/${workspaceId}/p/${projectId}/issues`;
    phase = 'create an issue and read it on the other device';
    await a.goto(aCore.url + issuePage);
    await a.getByRole('button', { name: /New issue/ }).first().click();
    const title = 'Change from the first device';
    await a.getByPlaceholder('Issue title').fill(title);
    await a.getByPlaceholder('Issue title').press('Enter');
    await expect(a.getByText(title, { exact: true }).first()).toBeVisible();
    // Wait for a normal app query to agree before opening the same issues list on B.
    await expect.poll(async () => {
      try {
        const list = await rpc(receiving, 'query', 'issues:list', { projectId });
        return JSON.stringify(list).includes(title);
      } catch {
        return false;
      }
    }, { timeout: 40_000 }).toBe(true);
    await b.goto(receiving.url + issuePage);
    await expect(b.getByText(title, { exact: true }).first()).toBeVisible();
    await Promise.all([a.goto(aCore.url + ownerRoute), b.goto(receiving.url + '/settings')]);
    await Promise.all([status(a, 'Up to date'), status(b, 'Up to date')]);
    await Promise.all([shot(a, 1280, 'real-a-up-to-date', 'Up to date'), shot(b, 1280, 'real-b-up-to-date', 'Up to date')]);
    console.log('PASS: both browser profiles caught up and B showed a new issue entered on A');
    if (!invited) process.exitCode = 2;
  } catch (error) {
    // Playwright's exception can quote a pasted value or include the page's text snapshot.
    for (const [name, profile] of [['A', aCore], ['B', receiving]]) {
      const reply = await profile.request('/api/sync', { action: 'status' }).catch(() => null);
      console.log(`${name}: ${reply?.status.state ?? 'no status'} (${[...profile.retries].join(', ') || 'no sync retries'})`);
    }
    throw new Error(`Real sync journey failed during ${phase} (${error.name})`);
  } finally {
    await Promise.all([a.close(), b.close(), receiving === bCore ? undefined : receiving.stop()]);
  }
}

const a = core('source');
const b = core('receiving');
let browser;
try {
  await Promise.all([a.start(), b.start()]);
  await rpc(a, 'mutation', 'users:ensure', { name: 'Sync Owner' });
  const workspaceId = await rpc(a, 'mutation', 'workspaces:create', { name: 'Studio workspace' });
  const projectId = await rpc(a, 'mutation', 'projects:create', { workspaceId, name: 'Follow-ups' });
  browser = await chromium.launch({ headless: true });
  await (values.real ? real : screenshots)(browser, a, b, workspaceId, projectId);
} finally {
  await Promise.all([browser?.close(), a.stop(), b.stop()]);
}
