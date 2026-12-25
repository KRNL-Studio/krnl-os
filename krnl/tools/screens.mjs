#!/usr/bin/env node
/* Opens screens of the desktop UI against a fresh core and says what failed on each: the boundary
   ("This page could not load."), each call the core refused or does not have, console errors and
   uncaught exceptions. The core is krnl-serve on a new database, serving the desktop bundle
   (hub/dist-desktop, `npm run build:desktop`); the browser is Playwright's (hub's node_modules),
   headless, signed in with the core's launch token.

     node krnl/tools/screens.mjs --core PATH/krnl-serve [--local] [--ui DIR] [--browser chromium|webkit]
                                 [--width 1440] [--height 900] [--theme light|dark]
                                 [--out DIR] [--keep] [--json FILE] [STEP]...
     node krnl/tools/screens.mjs --core PATH/krnl-serve --all --out DIR [--ui DIR] [--browser chromium|webkit]

   With no --local the page is a browser on a core, as a server or KRNL Cloud shows it: hosted, so
   Members, invite codes and Invite are there. --local makes the page the desktop app's own window on
   the Local home, the way krnl-desktop makes it: before any page script runs it defines
   `window.__KRNL_LOCAL__` (the launch token, a name, the window's label and platform) and a stand-in
   for the app's native side (`window.__TAURI_INTERNALS__`, see NATIVE below), and it answers
   `/api/native/connectors` as an app whose connectors are all off, since krnl-serve runs none. The
   UI then takes the local branch everywhere (src/shell/locality.ts): Sharing instead of Members, no
   Invite, the home switcher, Connectors in Settings. What the stand-in was asked for and could not
   answer is printed with each step as `native:`, and fails the step.

   --theme sets the system theme the page follows (a new device follows the system). --width and
   --height set the window; 390 wide is a phone.

   --all runs the whole matrix, one run after another: hosted and local, each at 1440 light and dark
   and at 390 (844 high) light and dark, into OUT/<mode>-<width>-<theme>/ with a report.json each. It
   prints one line a run and exits 1 if any run failed.

   With no STEP it opens every screen of the default list (defaultSteps below, which differs by
   mode and on a phone), starting with the welcome screen a new person sees. Hosted, it agrees to the Terms first if
   they show (only while hub/shared/legal.ts has LEGAL_LIVE on); the Local home never shows them, and
   a step they cover fails. Then it takes the steps. A STEP is one of
     /w/{ws}/settings          a route, opened in the app as a link click opens it (no reload); it
                               fails if the page ends somewhere else (a tab that is hidden redirects)
     load:/w/{ws}/settings     the same route, opened as a fresh page load
     click:ROLE:NAME           a click on the element with that role and accessible name
     fill:LABEL:TEXT           typing TEXT into the field labelled LABEL
     press:KEY                 a key press (ControlOrMeta+k, Escape, Enter, ?)
     see:TEXT                  a check that TEXT is on the page (anywhere, scrolled out of view too)
     dialog:NAME               a check that a dialog is open, whose name holds NAME (any dialog with no NAME)
     closed:                   a check that no dialog is open
     at:PATH                   a check that the page is at PATH
   Routes may use what the run made before the first step: {ws} the workspace, {general} its
   #general, {project} a project, {channel} its channel, {issue} an issue with two attached files,
   {doc} a page, {board} a board, {database} a database, {appPage} an App Page on it, {folder} an
   empty folder called "New folder", {fullFolder} a folder holding a page and a database.

   --out keeps a screenshot of each step there, the core's log, and contact-sheet.png (and .html),
   every screenshot on one sheet; --keep leaves the database too. It exits 1 when any step showed the
   boundary, had a call fail, threw, had a request to the core fail (but any feature probe in PROBES)
   or asked the stand-in app for a command it has no answer to. */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The screens a run opens with no STEP. A local workspace has no Members, invite codes, Invite or Share (they
 *  redirect away or are not there), and has Sharing and Connectors instead. A phone has no room for Share beside
 *  a project's tabs, so there it is in their menu. A route that redirects fails its step. */
export function defaultSteps(mode, phone = false) {
  const local = mode === 'local';
  const only = (yes, steps) => (yes ? steps : []);
  return [
    // The first run: the welcome screen a person with no workspace sees (after the Terms, when they show).
    '/welcome',
    '/w/{ws}/today',
    '/w/{ws}/projects',
    '/w/{ws}/projects/new',
    '/w/{ws}/inbox',
    '/w/{ws}/chat/{general}',
    '/w/{ws}/my-issues',
    '/w/{ws}/docs',
    '/w/{ws}/about',
    '/w/{ws}/decided',
    '/w/{ws}/agents',
    '/w/{ws}/history',
    '/w/{ws}/history/map',
    '/w/{ws}/settings',
    ...only(!local, ['/w/{ws}/settings/members', 'click:button:Invite', 'dialog:Invite to Screens', 'press:Escape', 'closed:']),
    ...only(local, ['/w/{ws}/settings/sharing']),
    '/w/{ws}/settings/rules',
    ...only(!local, ['/w/{ws}/settings/codes']),
    '/w/{ws}/settings/agents',
    'click:button:Connect a device',
    'dialog:Connect a device',
    'press:Escape',
    'closed:',
    '/w/{ws}/settings/archive',
    '/w/{ws}/settings/export',
    ...only(local, ['/w/{ws}/settings/connectors']),
    '/w/{ws}/p/{project}',
    ...only(!local, [...(phone ? ['click:button:More', 'click:menuitem:Share'] : ['click:button:Share']), 'dialog:Share Walk Launch', 'press:Escape', 'closed:']),
    '/w/{ws}/p/{project}/chat/{channel}',
    'see:launch-notes.txt',
    '/w/{ws}/p/{project}/issues',
    // The overlays: a new issue (C on the issues list), the command menu and the shortcut sheet.
    'press:c',
    'dialog:New issue',
    'press:Escape',
    'closed:',
    'press:ControlOrMeta+k',
    'dialog:Find or do anything',
    'press:Escape',
    'closed:',
    'press:?',
    'dialog:Keyboard shortcuts',
    'press:Escape',
    'closed:',
    '/w/{ws}/p/{project}/issues/{issue}',
    'see:checklist.txt',
    '/w/{ws}/p/{project}/product-docs',
    '/w/{ws}/p/{project}/releases',
    '/w/{ws}/p/{project}/devmode',
    '/w/{ws}/p/{project}/changelog',
    '/w/{ws}/p/{project}/docs',
    '/w/{ws}/p/{project}/docs/{doc}',
    '/w/{ws}/p/{project}/decided',
    '/w/{ws}/p/{project}/boards/{board}',
    '/w/{ws}/p/{project}/databases/{database}',
    '/w/{ws}/p/{project}/apps/{appPage}',
    '/w/{ws}/p/{project}/settings',
    '/w/{ws}/p/{project}/settings/tools',
    '/w/{ws}/p/{project}/settings/rules',
    ...only(!local, ['/w/{ws}/p/{project}/settings/members']),
    '/w/{ws}/p/{project}/settings/archive',
    '/w/{ws}/p/{project}/settings/danger',
    '/w/{ws}/p/{project}/f/{folder}',
    '/w/{ws}/p/{project}/f/{fullFolder}',
  ];
}

/** Routes the UI may ask only to learn whether this core has a feature, where a 404 is no failure. None: no
 *  request the UI makes in normal use may answer 404. Settings, Devices used to ask every core for a server's
 *  devices and invites; it now asks only a core whose /api/config says it has invites. */
export const PROBES = new Set();

/** Whether a request to the core that answered `status` fails the step it came in. */
export const failsStep = (pathname, status) => status >= 400 && !(status === 404 && PROBES.has(pathname));

/** A request the page dropped as it moved on (a navigation, an unmounted view): no failure. */
export const aborted = (errorText) => /ERR_ABORTED|cancelled/i.test(errorText ?? '');

/** What the stand-in desktop app answers each native command with: the Local home alone, no KRNL Cloud
 *  account, krnld not installed, no move under way. Anything else is refused, as an app without that
 *  command refuses it, and noted. */
export const NATIVE = {
  cloud_account: null,
  local_runner_status: { state: 'not_installed' },
  remote_home_status: { saved: false },
  remote_home_move_status: null,
  remote_home_move_interrupted: null,
  remember_theme: null,
  // Its windows never sleep: what a screen test looks at stays there.
  window_sleep: false,
  update_status: { current: '0.0.0', answered: null, is: 'off' },
  local_backup: { latest: null, verified: null, count: 0, bytes: 0, failure: null },
  'plugin:window|is_fullscreen': false,
  'plugin:window|set_background_color': null,
  'plugin:app|set_app_theme': null,
};

/** The script the page runs before its own, in --local: what krnl-desktop's `token_script` gives its
 *  window, and the stand-in native side. Its own function, so it runs in the page as written. As the
 *  app's, it gives the token to the core's own pages only. */
export function desktopWindow({ origin, token, name, answers }) {
  if (window.location.origin !== origin) return;
  const local = Object.freeze({ token, name, windowLabel: 'main-0', platform: 'linux' });
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: local, configurable: false });
  const refused = [];
  Object.defineProperty(window, '__screensRefused', { value: refused });
  window.__TAURI_INTERNALS__ = {
    invoke: (command) => {
      if (Object.prototype.hasOwnProperty.call(answers, command)) return Promise.resolve(answers[command]);
      refused.push(command);
      return Promise.reject(`The stand-in desktop app has no ${command}.`);
    },
  };
}

/** `/api/native/connectors` in --local: an app that runs connectors, all of them off. */
export function connectorsStatus() {
  const off = (id, available = true) => ({
    id,
    available,
    note: available ? null : 'Needs a public address for the service to call.',
    configured: false,
    enabled: false,
    config: null,
    secrets: {},
  });
  return {
    runtime: { node: { state: 'ready', version: '22.12.0' }, minimumNode: '20.0.0', bundled: false, download: null, downloadVersion: null },
    sidecar: { state: 'stopped' },
    workspace: null,
    connectors: [off('github'), off('stripe'), off('burn-alerts'), off('webhooks', false), off('gmail'), off('calendar')],
  };
}

export const fill = (text, s) => text.replace(/\{(\w+)\}/g, (m, k) => (s[k] === undefined ? m : String(s[k])));

/** The file name a step's screenshot gets: its number and the step, made safe. */
export const shotName = (n, template) => `${String(n).padStart(2, '0')}-${template.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'step'}.png`;

/** One page of every screenshot, each under its step and whether it passed. */
export function contactSheet(title, entries) {
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const cells = entries
    .filter((e) => e.shot)
    .map((e) => `<figure class="${e.bad ? 'bad' : ''}"><img src="${esc(path.basename(e.shot))}"><figcaption>${e.bad ? 'FAIL ' : ''}${esc(e.template)}</figcaption></figure>`)
    .join('\n');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
body{font:13px system-ui,sans-serif;margin:16px;background:#f3f3f1;color:#111}
h1{font-size:15px;font-weight:600;margin:0 0 12px}
main{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
figure{margin:0;background:#fff;border:1px solid #ddd;border-radius:6px;padding:6px}
figure.bad{border-color:#c33}
img{width:100%;display:block;border-radius:4px}
figcaption{margin-top:4px;word-break:break-all}
</style></head><body><h1>${esc(title)}</h1><main>
${cells}
</main></body></html>`;
}

/** Stop the core and only then remove its folder (unless `keep`): a core still shutting down writes its
 *  database's journal and blobs there, and would put back what was removed or leave the delete busy. A
 *  core that does not leave after SIGTERM within `graceMs` is killed. */
export async function stopThenRemove(child, dir, keep, graceMs = 10_000) {
  if (child && child.exitCode === null && child.signalCode === null) {
    const gone = once(child, 'exit');
    child.kill('SIGTERM');
    const late = setTimeout(() => child.kill('SIGKILL'), graceMs);
    await gone;
    clearTimeout(late);
  }
  if (keep) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    console.error(`could not remove ${dir}: ${e.message}`);
  }
}

function parseArgs(argv) {
  const OPTIONS = new Set(['--core', '--ui', '--browser', '--out', '--json', '--width', '--height', '--theme']);
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  const usage = (why) => {
    console.error(
      `${why}\nusage: screens.mjs --core PATH/krnl-serve [--local] [--ui DIR] [--browser chromium|webkit] [--width 1440] [--height 900] [--theme light|dark] [--out DIR] [--keep] [--json FILE] [STEP]...\n       screens.mjs --core PATH/krnl-serve --all --out DIR [--ui DIR] [--browser chromium|webkit] [--keep]`,
    );
    process.exit(2);
  };
  const a = {
    core: opt('--core'),
    ui: path.resolve(opt('--ui') ?? path.join(repo, 'hub', 'dist-desktop')),
    browser: opt('--browser') ?? 'chromium',
    out: opt('--out'),
    json: opt('--json'),
    keep: argv.includes('--keep'),
    local: argv.includes('--local'),
    all: argv.includes('--all'),
    width: Number(opt('--width') ?? 1440),
    height: Number(opt('--height') ?? 900),
    theme: opt('--theme') ?? 'light',
    steps: argv.filter((x, i) => !x.startsWith('--') && !OPTIONS.has(argv[i - 1])),
  };
  for (const x of argv) if (x.startsWith('--') && !OPTIONS.has(x) && !['--keep', '--local', '--all'].includes(x)) usage(`unknown option ${x}`);
  if (a.all && (a.local || a.steps.length || a.json || ['--width', '--height', '--theme'].some((o) => argv.includes(o)))) {
    usage('--all runs the default steps in every mode, width and theme: it takes no --local, --width, --height, --theme, --json or STEP');
  }
  if (a.all && !a.out) usage('--all needs --out DIR');
  if (!a.core || !fs.existsSync(a.core)) usage('--core PATH/krnl-serve is required');
  if (!fs.existsSync(path.join(a.ui, 'index.html'))) usage(`no desktop UI at ${a.ui}: run \`npm run build:desktop\` in hub/`);
  if (!['chromium', 'webkit'].includes(a.browser)) usage('--browser is chromium or webkit');
  if (!['light', 'dark'].includes(a.theme)) usage('--theme is light or dark');
  if (!(a.width > 0 && a.height > 0)) usage('--width and --height are numbers of pixels');
  return a;
}

async function main(A, ending) {
  const require = createRequire(path.join(repo, 'hub', 'package.json'));
  const { chromium, webkit } = require('playwright');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-screens-'));
  if (A.out) fs.mkdirSync(A.out, { recursive: true });
  let core;
  let browser;
  // Once, however the run ends. The core is waited for before its folder goes, so nothing it still writes
  // (the database's journal, a blob) races the delete; the delete retries what a slow exit left busy.
  let cleaning = null;
  const cleanup = () =>
    (cleaning ??= (async () => {
      await browser?.close().catch(() => {});
      await stopThenRemove(core, work, A.keep);
      if (A.keep) console.log(`kept ${work}`);
    })());
  ending.cleanup = cleanup;
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, () => void cleanup().then(() => process.exit(code)));
  }

  function startCore() {
    const log = A.out ? fs.createWriteStream(path.join(A.out, 'core.log')) : null;
    core = spawn(A.core, ['--db', path.join(work, 'krnl.db'), '--key-hex', crypto.randomBytes(32).toString('hex'), '--ui', A.ui, '--name', 'Screen Check', '--email', 'screens@example.com'], {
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

  /** A file uploaded as the app uploads one (src/knowledge/attachments.ts), for an issue or a channel. */
  async function upload(c, target, name, contentType, bytes) {
    const call = async (route, init) => {
      const res = await fetch(`${c.url}${route}`, { ...init, headers: { ...init.headers, authorization: `Bearer ${c.token}` } });
      if (!res.ok) throw new Error(`${route}: HTTP ${res.status} ${await res.text()}`);
      return res.json();
    };
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const s = await call('/api/attachments/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...target, name, size: bytes.length, contentType, sha256 }),
    });
    const root = `/api/attachments/${encodeURIComponent(s.uploadId)}`;
    for (let offset = 0, i = 0; offset < bytes.length; offset += s.chunkBytes, i++) {
      await call(`${root}/chunk/${i}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream', 'x-atlas-upload-key': s.uploadKey },
        body: bytes.subarray(offset, offset + s.chunkBytes),
      });
    }
    const done = await call(`${root}/finish`, { method: 'POST', headers: { 'x-atlas-upload-key': s.uploadKey } });
    return { storageId: done.storageId, name };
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
    // Attachments: a text file and a picture on the issue, and a file in the project's channel.
    await step('issueFiles', async () => {
      const files = [
        await upload(c, { issueId: s.issue }, 'checklist.txt', 'text/plain', Buffer.from('1. Write the notes\n2. Ship it\n')),
        await upload(c, { issueId: s.issue }, 'launch-board.png', 'image/png', solidPng(480, 300, [214, 120, 64])),
      ];
      await rpc(c, 'mutation', 'attachments:attachToIssue', { issueId: s.issue, files });
      return files.length;
    });
    await step('channelFile', async () => {
      const file = await upload(c, { channelId: s.channel }, 'launch-notes.txt', 'text/plain', Buffer.from('Launch notes\n'));
      return rpc(c, 'mutation', 'messages:send', { channelId: s.channel, body: 'The notes for the launch', files: [file] });
    });
    await step('doc', () => rpc(c, 'mutation', 'docs:create', { workspaceId: s.ws, projectId: s.project, title: 'Launch plan' }));
    await step('board', () => rpc(c, 'mutation', 'boards:create', { workspaceId: s.ws, projectId: s.project, name: 'Launch board' }));
    await step('database', () => rpc(c, 'mutation', 'databases:create', { workspaceId: s.ws, projectId: s.project, name: 'Launch tasks' }));
    await step('databaseProperties', async () => {
      const db = await rpc(c, 'query', 'databases:get', { databaseId: s.database });
      const ids = (db?.properties ?? db?.database?.properties ?? []).map((p) => p.id).filter((id) => /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(id));
      if (!ids.length) throw new Error(`databases:get gave no properties: ${JSON.stringify(db).slice(0, 200)}`);
      return ids;
    });
    // An App Page as the Apps tab's "from a database" makes one (src/appPages/core.ts databasePageSpec).
    await step('appPage', async () => {
      const v = await rpc(c, 'mutation', 'uiPages:create', {
        workspaceId: s.ws,
        projectId: s.project,
        title: 'Launch tasks',
        spec: {
          specVersion: 1,
          id: 'database_page',
          title: 'Launch tasks',
          root: {
            type: 'stack',
            id: 'root',
            children: [
              { type: 'grid', id: 'kpis', columns: 3, children: [{ type: 'kpi_card', id: 'rows', title: 'Rows', databaseId: s.database, aggregation: 'count', format: 'number' }] },
              { type: 'data_table', id: 'table', title: 'Launch tasks', databaseId: s.database, propertyIds: s.databaseProperties.slice(0, 6) },
            ],
          },
        },
      });
      return typeof v === 'string' ? v : v.id;
    });
    await step('folder', () => rpc(c, 'mutation', 'folders:create', { projectId: s.project, name: 'New folder' }));
    await step('fullFolder', () => rpc(c, 'mutation', 'folders:create', { projectId: s.project, name: 'Launch notes' }));
    await step('folderDoc', () => rpc(c, 'mutation', 'docs:create', { workspaceId: s.ws, projectId: s.project, folderId: s.fullFolder, title: 'Filed page' }));
    await step('folderDatabase', () => rpc(c, 'mutation', 'databases:create', { workspaceId: s.ws, projectId: s.project, folderId: s.fullFolder, name: 'Filed database' }));
    return { s, made };
  }

  const c = await startCore();
  const { s, made } = await seed(c);
  for (const m of made) console.log(m);

  browser = await (A.browser === 'webkit' ? webkit : chromium).launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: A.width, height: A.height }, colorScheme: A.theme });
  if (A.local) {
    await context.addInitScript(desktopWindow, { origin: new URL(c.url).origin, token: c.token, name: 'Screen Check', answers: NATIVE });
    await context.route(`${c.url}/api/native/connectors`, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(connectorsStatus()) }),
    );
  }
  const page = await context.newPage();
  // What happened during the current step.
  let now = null;
  const fresh = () => ({ failedCalls: [], consoleErrors: [], pageErrors: [], httpErrors: [], probes: [], native: [] });
  let inflight = 0;
  page.on('request', (req) => {
    if (req.url().includes('/api/rpc')) inflight++;
  });
  page.on('requestfinished', (req) => {
    if (req.url().includes('/api/rpc')) inflight--;
  });
  page.on('requestfailed', (req) => {
    if (req.url().includes('/api/rpc')) inflight--;
    const url = new URL(req.url());
    if (url.origin !== new URL(c.url).origin || aborted(req.failure()?.errorText)) return;
    now?.httpErrors.push(`${req.method()} ${url.pathname}: ${req.failure()?.errorText}`);
  });
  page.on('response', async (res) => {
    const url = new URL(res.url());
    if (url.origin !== new URL(c.url).origin) return;
    if (!url.pathname.startsWith('/api/rpc')) {
      const said = `${res.request().method()} ${url.pathname}: HTTP ${res.status()}`;
      if (failsStep(url.pathname, res.status())) now?.httpErrors.push(said);
      else if (res.status() >= 400) now?.probes.push(said);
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
  // The native commands the stand-in refused since the last look.
  const refusedNative = async () => (A.local ? page.evaluate(() => window.__screensRefused?.splice(0) ?? []).catch(() => []) : []);

  // Signed in as the desktop window is: in --local the token is the window's own; otherwise the launch
  // token in the address, which the bundle moves out of it.
  now = fresh();
  await page.goto(A.local ? `${c.url}/w/${s.ws ?? ''}` : `${c.url}/w/${s.ws ?? ''}#krnl=${c.token}`);
  await settle();

  // Hosted, the Terms are agreed to first if they show, as a person does once. The Local home never asks: there
  // the gate is left up, and the steps it covers fail.
  const agree = page.getByRole('button', { name: 'I agree', exact: true });
  if (!A.local && (await agree.count())) {
    await agree.first().click({ timeout: 5000 });
    await settle();
  }

  const report = [];
  let n = 0;
  for (const template of A.steps.length ? A.steps : defaultSteps(A.local ? 'local' : 'hosted', A.width < 768)) {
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
      } else if (!/^(see|dialog|closed|at):/.test(step)) throw new Error('is not a step');
    } catch (e) {
      now.pageErrors.push(`the step itself failed: ${e.message.split('\n')[0]}`);
    }
    await settle();
    if (step.startsWith('see:') && !(await page.getByText(step.slice(4)).count())) now.pageErrors.push(`"${step.slice(4)}" is not on the page`);
    const open = page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible');
    if (step === 'closed:' && (await open.count())) now.pageErrors.push('a dialog is still open');
    if (step.startsWith('dialog:')) {
      const name = step.slice(7);
      const found = name ? open.filter({ has: page.getByText(name, { exact: false }) }).or(page.getByRole('dialog', { name })) : open;
      if (!(await found.count())) now.pageErrors.push(name ? `no dialog "${name}" is open` : 'no dialog is open');
    }
    if (step.startsWith('at:') && new URL(page.url()).pathname !== step.slice(3)) now.pageErrors.push(`the page is at ${new URL(page.url()).pathname}, not ${step.slice(3)}`);
    // The Terms come before everything: a step that shows them saw nothing of its own.
    if (!/Before you go on|I agree/.test(step) && (await page.getByRole('button', { name: 'I agree', exact: true }).count())) now.pageErrors.push('the Terms gate covers the page');
    now.native.push(...(await refusedNative()));
    const alert = page.getByRole('alert').filter({ hasText: 'could not load' });
    const boundary = (await alert.count()) ? (await alert.first().innerText()).replace(/\s+/g, ' ').trim() : null;
    const after = new URL(page.url()).pathname;
    if (step.startsWith('/') && after !== new URL(step, c.url).pathname) now.pageErrors.push(`the route ended at ${after}`);
    const shot = A.out ? path.join(A.out, shotName(n, template)) : null;
    if (shot) await page.screenshot({ path: shot }).catch(() => {});
    const bad = !!(boundary || now.failedCalls.length || now.pageErrors.length || now.httpErrors.length || now.native.length);
    const entry = { step, template, before, after, boundary, ...now, shot, bad };
    report.push(entry);
    console.log(`${bad ? 'FAIL' : 'ok  '} ${template}${after !== before && !step.startsWith('/') ? ` (now at ${after})` : ''}`);
    if (boundary) console.log(`     boundary: ${boundary}`);
    for (const f of now.failedCalls) console.log(`     call: ${f}`);
    for (const e of now.pageErrors) console.log(`     thrown: ${e.split('\n')[0]}`);
    for (const e of now.consoleErrors.slice(0, 3)) console.log(`     console: ${e.split('\n')[0].slice(0, 300)}`);
    for (const e of now.httpErrors) console.log(`     http: ${e}`);
    for (const e of now.probes) console.log(`     probe: ${e} (the page asks to learn what this core has)`);
    for (const e of now.native) console.log(`     native: the stand-in app has no ${e}`);
  }
  const failed = report.filter((r) => r.bad).length;
  if (A.json) fs.writeFileSync(A.json, JSON.stringify({ mode: A.local ? 'local' : 'hosted', width: A.width, theme: A.theme, seeded: s, seedFailures: made, steps: report }, null, 2));
  if (A.out) {
    // The sheet is a help to the eye: a run whose sheet fails still has its screenshots and its report.
    try {
      const title = `${A.local ? 'local' : 'hosted'}, ${A.width} wide, ${A.theme}: ${failed} of ${report.length} steps failed`;
      const html = path.join(A.out, 'contact-sheet.html');
      fs.writeFileSync(html, contactSheet(title, report));
      const sheet = await context.newPage();
      await sheet.setViewportSize({ width: 1600, height: 900 });
      await sheet.goto(pathToFileURL(html).href);
      await sheet.screenshot({ path: path.join(A.out, 'contact-sheet.png'), fullPage: true });
    } catch (e) {
      console.log(`no contact sheet: ${e.message}`);
    }
  }
  console.log(`${failed} of ${report.length} steps failed`);
  return failed ? 1 : 0;
}

/** The runs --all makes: each mode at 1440 and at 390 (a phone), light and dark. */
export function matrix() {
  return ['hosted', 'local'].flatMap((mode) =>
    [[1440, 900], [390, 844]].flatMap(([width, height]) => ['light', 'dark'].map((theme) => ({ mode, width, height, theme, name: `${mode}-${width}-${theme}` }))),
  );
}

/** --all: every run of the matrix in turn, each its own process with its own core, as one run is. */
async function all(A) {
  const shared = ['--core', A.core, '--ui', A.ui, '--browser', A.browser, ...(A.keep ? ['--keep'] : [])];
  const results = [];
  for (const run of matrix()) {
    const out = path.join(A.out, run.name);
    const args = [...shared, '--width', String(run.width), '--height', String(run.height), '--theme', run.theme, '--out', out, '--json', path.join(out, 'report.json')];
    if (run.mode === 'local') args.push('--local');
    fs.mkdirSync(out, { recursive: true });
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const log = fs.createWriteStream(path.join(out, 'run.log'));
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    const [code, signal] = await once(child, 'exit');
    let failed = '?';
    try {
      const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
      failed = `${report.steps.filter((x) => x.bad).length} of ${report.steps.length}`;
    } catch {
      // No report: the run ended before its steps. Its log says why.
    }
    results.push({ ...run, code: code ?? signal });
    console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${run.name}: ${failed} steps failed (${path.join(out, 'run.log')})`);
  }
  const bad = results.filter((r) => r.code !== 0);
  console.log(bad.length ? `${bad.length} of ${results.length} runs failed` : `all ${results.length} runs passed`);
  return bad.length ? 1 : 0;
}

/** A PNG of one colour, `width` by `height`, for an attached picture a person would attach: big enough
 *  that its preview shows. */
export function solidPng(width, height, [r, g, b]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const x of bytes) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [r, g, b]).flat())]);
  const pixels = zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]);
}

const isMain = (() => {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isMain) {
  const ending = { cleanup: async () => {} };
  const A = parseArgs(process.argv.slice(2));
  (A.all ? all(A) : main(A, ending)).then(
    async (code) => {
      await ending.cleanup();
      process.exit(code);
    },
    async (e) => {
      console.error(e.stack ?? e.message);
      await ending.cleanup();
      process.exit(2);
    },
  );
}
