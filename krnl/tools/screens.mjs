#!/usr/bin/env node
/* Opens screens of the desktop UI against a fresh core and says what failed on each: the boundary
   ("This page could not load."), each call the core refused or does not have, console errors and
   uncaught exceptions. The core is krnl-serve on a new database, serving the desktop bundle
   (hub/dist-desktop, `npm run build:desktop`); the browser is Playwright's (hub's node_modules),
   headless, signed in with the core's launch token as the desktop window is.

     node krnl/tools/screens.mjs --core PATH/krnl-serve [--ui DIR] [--browser chromium|webkit]
                                 [--out DIR] [--keep] [--json FILE] [STEP]...

   With no STEP it opens every screen of the default list below. A STEP is one of
     /w/{ws}/settings          a route, opened in the app as a link click opens it (no reload)
     load:/w/{ws}/settings     the same route, opened as a fresh page load
     click:ROLE:NAME           a click on the element with that role and accessible name
     fill:LABEL:TEXT           typing TEXT into the field labelled LABEL
     press:KEY                 a key press (Meta+Comma, Escape, Enter)
     see:TEXT                  a check that TEXT is on the page (anywhere, scrolled out of view too)
   Routes may use what the run made before the first step: {ws} the workspace, {general} its
   #general, {project} a project, {channel} its channel, {issue} an issue, {doc} a page, {board} a
   board, {database} a database, {folder} an empty folder called "New folder", {fullFolder} a folder
   holding a page and a database.

   --out keeps a screenshot of each step there (and the core's log); --keep leaves the database too.
   It exits 1 when any step showed the boundary, had a call fail, or threw. */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const OPTIONS = new Set(['--core', '--ui', '--browser', '--out', '--json']);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const usage = (why) => {
  console.error(`${why}\nusage: screens.mjs --core PATH/krnl-serve [--ui DIR] [--browser chromium|webkit] [--out DIR] [--keep] [--json FILE] [STEP]...`);
  process.exit(2);
};
const CORE = opt('--core');
const UI = path.resolve(opt('--ui') ?? path.join(repo, 'hub', 'dist-desktop'));
const BROWSER = opt('--browser') ?? 'chromium';
const OUT = opt('--out');
const JSON_OUT = opt('--json');
const KEEP = argv.includes('--keep');
if (!CORE || !fs.existsSync(CORE)) usage('--core PATH/krnl-serve is required');
if (!fs.existsSync(path.join(UI, 'index.html'))) usage(`no desktop UI at ${UI}: run \`npm run build:desktop\` in hub/`);
if (!['chromium', 'webkit'].includes(BROWSER)) usage('--browser is chromium or webkit');
const STEPS = argv.filter((a, i) => !a.startsWith('--') && !OPTIONS.has(argv[i - 1]));

const DEFAULT_STEPS = [
  '/w/{ws}/inbox',
  '/w/{ws}/chat/{general}',
  '/w/{ws}/my-issues',
  '/w/{ws}/docs',
  '/w/{ws}/boards',
  '/w/{ws}/agents',
  '/w/{ws}/history',
  '/w/{ws}/history/map',
  '/w/{ws}/settings',
  '/w/{ws}/settings/members',
  '/w/{ws}/settings/rules',
  '/w/{ws}/settings/codes',
  '/w/{ws}/settings/agents',
  '/w/{ws}/settings/archive',
  '/w/{ws}/settings/export',
  '/connections',
  '/w/{ws}/p/{project}',
  '/w/{ws}/p/{project}/chat/{channel}',
  '/w/{ws}/p/{project}/issues',
  '/w/{ws}/p/{project}/issues/{issue}',
  '/w/{ws}/p/{project}/product-docs',
  '/w/{ws}/p/{project}/releases',
  '/w/{ws}/p/{project}/devmode',
  '/w/{ws}/p/{project}/changelog',
  '/w/{ws}/p/{project}/docs',
  '/w/{ws}/p/{project}/docs/{doc}',
  '/w/{ws}/p/{project}/boards',
  '/w/{ws}/p/{project}/boards/{board}',
  '/w/{ws}/p/{project}/databases/{database}',
  '/w/{ws}/p/{project}/archive',
  '/w/{ws}/p/{project}/rules',
  '/w/{ws}/p/{project}/f/{folder}',
  '/w/{ws}/p/{project}/f/{fullFolder}',
];

const require = createRequire(path.join(repo, 'hub', 'package.json'));
const { chromium, webkit } = require('playwright');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-screens-'));
if (OUT) fs.mkdirSync(OUT, { recursive: true });
let core;
let browser;
const cleanup = async () => {
  await browser?.close().catch(() => {});
  core?.kill('SIGTERM');
  if (!KEEP) fs.rmSync(work, { recursive: true, force: true });
};
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => void cleanup().then(() => process.exit(130)));
}

function startCore() {
  const log = OUT ? fs.createWriteStream(path.join(OUT, 'core.log')) : null;
  core = spawn(CORE, ['--db', path.join(work, 'krnl.db'), '--key-hex', crypto.randomBytes(32).toString('hex'), '--ui', UI, '--name', 'Screen Check', '--email', 'screens@example.com'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NO_COLOR: '1' },
  });
  const coreLog = [];
  core.stderr.on('data', (c) => {
    log?.write(c);
    coreLog.push(...c.toString().split('\n').filter(Boolean));
  });
  return new Promise((resolve, reject) => {
    let out = '';
    core.stdout.on('data', (c) => {
      out += c;
      const line = out.split('\n').find((l) => l.startsWith('{'));
      if (line) resolve({ ...JSON.parse(line), coreLog });
    });
    core.on('exit', (code) => reject(new Error(`krnl-serve exited (${code}) before it listened:\n${coreLog.slice(-20).join('\n')}`)));
  });
}

async function rpc(c, kind, fnPath, args) {
  const res = await fetch(`${c.url}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${c.token}` },
    body: JSON.stringify({ calls: [{ kind, path: fnPath, args }] }),
  });
  const r = (await res.json()).results[0];
  if (r.status !== 'success') throw new Error(`${fnPath}: ${r.errorMessage}`);
  return r.value;
}

/** What the routes name: made through the core as the UI would make it. A step that fails is said,
 *  and the routes needing it are skipped. */
async function seed(c) {
  const s = {};
  const made = [];
  const step = async (name, f) => {
    try {
      s[name] = await f();
    } catch (e) {
      made.push(`could not make {${name}}: ${e.message}`);
    }
  };
  await step('me', () => rpc(c, 'mutation', 'users:ensure', { name: 'Screen Check', email: 'screens@example.com' }));
  await step('ws', () => rpc(c, 'mutation', 'workspaces:create', { name: 'Screens' }));
  await step('general', async () => (await rpc(c, 'query', 'workspaces:get', { workspaceId: s.ws })).channels.find((ch) => !ch.projectId)._id);
  await step('project', () => rpc(c, 'mutation', 'projects:create', { workspaceId: s.ws, name: 'Walk Launch' }));
  await step('channel', () => rpc(c, 'mutation', 'channels:create', { workspaceId: s.ws, projectId: s.project, name: 'Launch Room' }));
  await step('issue', async () => {
    const v = await rpc(c, 'mutation', 'issues:create', { projectId: s.project, title: 'Write the launch checklist', status: 'todo', priority: 2 });
    return typeof v === 'string' ? v : v.id ?? v._id;
  });
  await step('doc', () => rpc(c, 'mutation', 'docs:create', { workspaceId: s.ws, projectId: s.project, title: 'Launch plan' }));
  await step('board', () => rpc(c, 'mutation', 'boards:create', { workspaceId: s.ws, projectId: s.project, name: 'Launch board' }));
  await step('database', () => rpc(c, 'mutation', 'databases:create', { workspaceId: s.ws, projectId: s.project, name: 'Launch tasks' }));
  await step('folder', () => rpc(c, 'mutation', 'folders:create', { projectId: s.project, name: 'New folder' }));
  await step('fullFolder', () => rpc(c, 'mutation', 'folders:create', { projectId: s.project, name: 'Launch notes' }));
  await step('folderDoc', () => rpc(c, 'mutation', 'docs:create', { workspaceId: s.ws, projectId: s.project, folderId: s.fullFolder, title: 'Filed page' }));
  await step('folderDatabase', () => rpc(c, 'mutation', 'databases:create', { workspaceId: s.ws, projectId: s.project, folderId: s.fullFolder, name: 'Filed database' }));
  return { s, made };
}

const fill = (text, s) => text.replace(/\{(\w+)\}/g, (m, k) => (s[k] === undefined ? m : String(s[k])));

async function main() {
  const c = await startCore();
  const { s, made } = await seed(c);
  for (const m of made) console.log(m);

  browser = await (BROWSER === 'webkit' ? webkit : chromium).launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  // What happened during the current step.
  let now = null;
  const fresh = () => ({ failedCalls: [], consoleErrors: [], pageErrors: [], httpErrors: [] });
  let inflight = 0;
  page.on('request', (req) => {
    if (req.url().includes('/api/rpc')) inflight++;
  });
  page.on('requestfinished', (req) => {
    if (req.url().includes('/api/rpc')) inflight--;
  });
  page.on('requestfailed', (req) => {
    if (req.url().includes('/api/rpc')) inflight--;
    now?.httpErrors.push(`${req.method()} ${new URL(req.url()).pathname}: ${req.failure()?.errorText}`);
  });
  page.on('response', async (res) => {
    const url = new URL(res.url());
    if (url.origin !== new URL(c.url).origin) return;
    if (!url.pathname.startsWith('/api/rpc')) {
      if (res.status() >= 400) now?.httpErrors.push(`${res.request().method()} ${url.pathname}: HTTP ${res.status()}`);
      return;
    }
    const step = now;
    try {
      const calls = JSON.parse(res.request().postData() ?? '{}').calls ?? [];
      const { results } = await res.json();
      results.forEach((r, i) => {
        if (r.status !== 'success') step?.failedCalls.push(`${calls[i]?.kind} ${calls[i]?.path}: ${r.errorMessage}${r.errorData ? ` ${JSON.stringify(r.errorData)}` : ''}`);
      });
    } catch (e) {
      step?.httpErrors.push(`/api/rpc: ${e.message}`);
    }
  });
  page.on('console', (m) => {
    if (m.type() === 'error') now?.consoleErrors.push(m.text().slice(0, 600));
  });
  page.on('pageerror', (e) => now?.pageErrors.push(`${e.message}\n${(e.stack ?? '').split('\n').slice(0, 4).join('\n')}`));

  const settle = async () => {
    // Until no call is in flight for half a second, or ten seconds have passed.
    const end = Date.now() + 10_000;
    let quietSince = Date.now();
    while (Date.now() < end) {
      await page.waitForTimeout(100);
      if (inflight > 0) quietSince = Date.now();
      else if (Date.now() - quietSince > 500) break;
    }
  };

  // Signed in as the desktop window is: the launch token, which the bundle moves out of the address.
  now = fresh();
  await page.goto(`${c.url}/w/${s.ws ?? ''}#krnl=${c.token}`);
  await settle();

  const report = [];
  let n = 0;
  for (const template of STEPS.length ? STEPS : DEFAULT_STEPS) {
    const step = fill(template, s);
    n++;
    now = fresh();
    const before = new URL(page.url()).pathname;
    try {
      if (/\{\w+\}/.test(step)) throw new Error('names something the run could not make');
      if (step.startsWith('/')) {
        // As a link in the app opens it: the router's own navigation, no reload.
        await page.evaluate((to) => {
          window.history.pushState({}, '', to);
          window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
        }, step);
      } else if (step.startsWith('load:')) {
        await page.goto(`${c.url}${step.slice(5)}`);
      } else if (step.startsWith('click:')) {
        const [, role, ...name] = step.split(':');
        await page.getByRole(role, { name: name.join(':'), exact: true }).first().click({ timeout: 5000 });
      } else if (step.startsWith('fill:')) {
        const [, label, ...text] = step.split(':');
        await page.getByLabel(label, { exact: true }).first().fill(text.join(':'), { timeout: 5000 });
      } else if (step.startsWith('press:')) {
        await page.keyboard.press(step.slice(6));
      } else if (!step.startsWith('see:')) throw new Error('is not a step');
    } catch (e) {
      now.pageErrors.push(`the step itself failed: ${e.message.split('\n')[0]}`);
    }
    await settle();
    if (step.startsWith('see:') && !(await page.getByText(step.slice(4)).count())) now.pageErrors.push(`"${step.slice(4)}" is not on the page`);
    const alert = page.getByRole('alert').filter({ hasText: 'could not load' });
    const boundary = (await alert.count()) ? (await alert.first().innerText()).replace(/\s+/g, ' ').trim() : null;
    const after = new URL(page.url()).pathname;
    const shot = OUT ? path.join(OUT, `${String(n).padStart(2, '0')}-${template.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)}.png`) : null;
    if (shot) await page.screenshot({ path: shot }).catch(() => {});
    const entry = { step, before, after, boundary, ...now, shot };
    report.push(entry);
    const bad = boundary || now.failedCalls.length || now.pageErrors.length;
    console.log(`${bad ? 'FAIL' : 'ok  '} ${template}${after !== before && !step.startsWith('/') ? ` (now at ${after})` : ''}`);
    if (boundary) console.log(`     boundary: ${boundary}`);
    for (const f of now.failedCalls) console.log(`     call: ${f}`);
    for (const e of now.pageErrors) console.log(`     thrown: ${e.split('\n')[0]}`);
    for (const e of now.consoleErrors.slice(0, 3)) console.log(`     console: ${e.split('\n')[0].slice(0, 300)}`);
    for (const e of now.httpErrors) console.log(`     http: ${e}`);
  }
  if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify({ seeded: s, seedFailures: made, steps: report }, null, 2));
  return report.some((r) => r.boundary || r.failedCalls.length || r.pageErrors.length) ? 1 : 0;
}

main().then(
  async (code) => {
    await cleanup();
    process.exit(code);
  },
  async (e) => {
    console.error(e.stack ?? e.message);
    await cleanup();
    process.exit(2);
  },
);
