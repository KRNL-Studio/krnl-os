#!/usr/bin/env node
// Drive a local Atlas the way a person does, and keep the proof. See SKILL.md next to this file.
//
//   node .claude/skills/verify/atlas-verify.mjs up [--preview]     start (and seed) this checkout's instance
//   node .claude/skills/verify/atlas-verify.mjs doctor             is the instance worth driving?
//   node .claude/skills/verify/atlas-verify.mjs dogfood [--phone]   fresh issue, agent/run and chat journey; always cleans up
//   node .claude/skills/verify/atlas-verify.mjs info               URLs, ids and paths, as JSON
//   node .claude/skills/verify/atlas-verify.mjs shot <route> [--name n] [--phone] [--dark] [--signed-out]
//   node .claude/skills/verify/atlas-verify.mjs run <script.mjs> [--phone] [--dark] [--gpu]
//   node .claude/skills/verify/atlas-verify.mjs rpc <query|mutation|action> <module:function> ['<json args>']
//   node .claude/skills/verify/atlas-verify.mjs down [--keep-data]
//
// Each checkout gets its own port and Postgres schema (derived from its path), so worktrees never
// drive one another's instance. Only loopback Postgres is accepted; production settings in the
// environment or hub/.env.local are never passed to the server.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { serverEnvironment } from './environment.mjs';

const skill = import.meta.dirname;
const root = fs.realpathSync(path.resolve(skill, '../../..'));
const hub = path.join(root, 'hub');
const need = createRequire(path.join(hub, 'package.json'));

const key = createHash('sha1').update(root).digest('hex').slice(0, 8);
const state = path.join(root, '.verify');
const stateFile = path.join(state, 'state.json');
const evidence = process.env.ATLAS_VERIFY_OUT ?? path.join(state, 'evidence');
const DB = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const USER = `verify|${key}`;

const [command, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith('--')));
const args = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1] === '--name'));
const option = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);

const read = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null);
const write = (s) => {
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const fail = (message) => {
  console.error(`atlas-verify: ${message}`);
  process.exit(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const kind = (s) => (s.preview ? 'preview' : s.built ? 'built app' : 'app');

function portFor(preview) {
  return 5300 + (parseInt(key.slice(0, 6), 16) % 500) * 2 + (preview ? 1 : 0);
}

/** Only runtime settings pass through. The preview has no backend settings. */
function serverEnv(port, schema) {
  return serverEnvironment(process.env, { database: DB, schema, user: USER, port, key });
}

async function rpc(base, kind, fn, fnArgs = {}, token = 'dev') {
  const res = await fetch(`${base}/api/rpc`, {
    method: 'POST',
    // A fresh connection each time. A journey that blocks the event loop past the server's keep-alive (doc-mentions
    // runs as-person.mts with execFileSync) left fetch reusing a socket the server had closed: "fetch failed, other
    // side closed". Retrying instead could run a mutation twice.
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, connection: 'close' },
    body: JSON.stringify({ calls: [{ kind, path: fn, args: fnArgs }] }),
  });
  if (!res.ok) throw new Error(`${fn}: HTTP ${res.status}`);
  const [r] = (await res.json()).results;
  if (r.status !== 'success') throw new Error(`${fn}: ${r.errorMessage}${r.errorData ? ` ${JSON.stringify(r.errorData)}` : ''}`);
  return r.value;
}

async function waitFor(check, ms, what) {
  const until = Date.now() + ms;
  let last;
  while (Date.now() < until) {
    try {
      if (await check()) return;
    } catch (e) {
      last = e;
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
}

/** Sample content to drive: a workspace with a project, a channel and message, an issue, a page and a board. */
/** The Terms version the app asks for (hub/shared/legal.ts), so a seeded person is past the Terms gate. */
function termsVersion() {
  const m = fs.readFileSync(path.join(hub, 'shared/legal.ts'), 'utf8').match(/TERMS_VERSION = (\d+)/);
  if (!m) throw new Error('TERMS_VERSION not found in hub/shared/legal.ts');
  return Number(m[1]);
}

async function seed(base) {
  await rpc(base, 'mutation', 'users:ensure', { name: 'Verify Owner' });
  // A person who has used the app has agreed to the Terms; journeys that test the gate use a new person.
  await rpc(base, 'mutation', 'users:acceptTerms', { version: termsVersion() });
  const workspaceId = await rpc(base, 'mutation', 'workspaces:create', { name: 'Verify' });
  const projectId = await rpc(base, 'mutation', 'projects:create', { workspaceId, name: 'Launch' });
  const channelId = await rpc(base, 'mutation', 'channels:create', { workspaceId, projectId, name: 'launch' });
  await rpc(base, 'mutation', 'messages:send', { channelId, body: 'Kick-off: the launch checklist is in the Launch plan page.' });
  const issue = await rpc(base, 'mutation', 'issues:create', { projectId, title: 'Write the launch checklist', status: 'todo', priority: 2 });
  const docId = await rpc(base, 'mutation', 'docs:create', { workspaceId, projectId, title: 'Launch plan' });
  const boardId = await rpc(base, 'mutation', 'boards:create', { workspaceId, projectId, name: 'Launch map' });
  const w = `/w/${workspaceId}`;
  return {
    ids: { workspaceId, projectId, channelId, issueId: issue.id, issueKey: issue.key, docId, boardId },
    routes: {
      inbox: `${w}/inbox`,
      project: `${w}/p/${projectId}`,
      issues: `${w}/p/${projectId}/issues`,
      chat: `${w}/p/${projectId}/chat/${channelId}`,
      knowledge: `${w}/docs`,
      doc: `${w}/p/${projectId}/docs/${docId}`,
      boards: `${w}/p/${projectId}/boards`,
      board: `${w}/p/${projectId}/boards/${boardId}`,
      agents: `${w}/agents`,
      history: `${w}/history`,
      settings: `${w}/settings`,
    },
  };
}

async function up() {
  const preview = flags.has('--preview');
  const built = flags.has('--built');
  if (preview && built) fail('--built is the real app as it is deployed; --preview is the design preview with no backend');
  const prior = read();
  if (prior && alive(prior.pid)) {
    if (prior.preview === preview && !!prior.built === built) return console.log(JSON.stringify(prior, null, 2));
    fail(`an instance (${kind(prior)}) is already running for this checkout; run down first`);
  }
  const host = new URL(DB).hostname;
  if (!preview && !['127.0.0.1', 'localhost', '[::1]'].includes(host)) fail(`refusing non-loopback database ${host}`);
  const port = portFor(preview);
  const schema = `atlas_verify_${key}`;
  const base = `http://127.0.0.1:${port}`;
  if (await fetch(base).then(() => true, () => false)) fail(`port ${port} is already in use by something this skill did not start`);
  fs.mkdirSync(state, { recursive: true });
  const log = fs.openSync(path.join(state, 'server.log'), 'w');
  const config = preview ? 'vite.preview.config.ts' : 'vite.verify.config.ts';
  const vite = path.join(hub, 'node_modules/vite/bin/vite.js');
  // Built: the bundles a person downloads, not the dev server's hundreds of modules (timing, KOB-83).
  const dist = path.join(state, 'dist');
  if (built) {
    // The build is told only where live updates come from (vite.verify.config.ts bakes that address into the
    // bundles): the server's settings stay with the server.
    const env = { ...serverEnv(port, null), ATLAS_REALTIME: 'local', ATLAS_PUBLIC_URL: base };
    const b = spawnSync(process.execPath, [vite, 'build', '--config', config, '--outDir', dist, '--emptyOutDir', '--logLevel', 'warn'], { cwd: hub, env, stdio: ['ignore', log, log] });
    if (b.status !== 0) fail(`the build failed; see ${path.join(state, 'server.log')}`);
  }
  if (!preview) {
    const p = spawnSync(process.execPath, ['--import', 'tsx', path.join(skill, 'provision.mts'), DB, schema], { cwd: hub, stdio: 'inherit' });
    if (p.status !== 0) fail('could not create the schema (is the test Postgres up? see SKILL.md)');
  }
  const child = spawn(process.execPath, [vite, ...(built ? ['preview', '--outDir', dist] : []), '--config', config, '--port', String(port), '--strictPort', '--host', '127.0.0.1'], {
    cwd: hub,
    env: serverEnv(port, preview ? null : schema),
    detached: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  const s = { preview, built, pid: child.pid, port, url: base, schema: preview ? null : schema, user: preview ? null : USER, evidence, log: path.join(state, 'server.log'), startedAt: new Date().toISOString() };
  write(s);
  try {
    await waitFor(async () => (await fetch(base)).ok, 60_000, 'the web server');
    if (!preview) {
      await waitFor(async () => (await fetch(`${base}/api/health`)).ok, 60_000, '/api/health');
      Object.assign(s, await seed(base));
    } else {
      s.routes = { inbox: '/w/ws1/inbox', project: '/w/ws1/p/p_atlas', issues: '/w/ws1/p/p_atlas/issues', knowledge: '/w/ws1/docs', boards: '/w/ws1/boards', agents: '/w/ws1/agents' };
    }
    // Ready means usable: the app's own shell has rendered at least once.
    await capture(s, s.routes.inbox, { name: 'ready', quiet: true });
  } catch (e) {
    console.error(`atlas-verify: ${e.message}; the server log is ${s.log}`);
    await down(true);
    process.exit(1);
  }
  write(s);
  console.log(JSON.stringify(s, null, 2));
}

async function doctor() {
  const s = read();
  const out = { checkout: root, instance: s ? `${kind(s)} on ${s.url}` : 'none (run up)', checks: {} };
  if (!s) {
    console.log(JSON.stringify(out, null, 2));
    process.exit(1);
  }
  const c = out.checks;
  c.processAlive = alive(s.pid);
  c.webServer = await fetch(s.url).then((r) => r.ok, () => false);
  if (!s.preview) {
    c.api = await fetch(`${s.url}/api/health`).then((r) => r.ok, () => false);
    // Our data on this port proves it is this checkout's instance, not another one.
    try {
      const mine = await rpc(s.url, 'query', 'workspaces:mine');
      c.signedInAsVerifyUser = (await rpc(s.url, 'query', 'users:me'))?.name === 'Verify Owner';
      c.seededWorkspacePresent = mine.some((w) => w._id === s.ids?.workspaceId);
    } catch (e) {
      c.signedInAsVerifyUser = false;
      c.error = e.message;
    }
  }
  out.healthy = Object.entries(c).every(([k, v]) => k === 'error' || v === true);
  if (!out.healthy) out.hint = `see ${s.log}; down then up usually fixes a stale instance`;
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.healthy ? 0 : 1);
}

/* --gpu: the installed Chrome, in a window, drawing with the machine's graphics card. Headless Chromium
   draws in software, so its frame times say little about what a person sees. On Linux Chrome is told to
   draw on the Wayland desktop (the ROG's). */
function gpuLaunch() {
  const linux = process.platform === 'linux';
  return {
    channel: 'chrome',
    headless: false,
    ...(linux && { args: ['--ozone-platform=wayland'], env: { ...process.env, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || 'wayland-0' } }),
  };
}

async function browser(s, opts) {
  const { chromium } = need('playwright');
  const b = await chromium.launch(opts.gpu ? gpuLaunch() : {});
  const errors = [];
  /* A signed-in page in a context of its own. `as` names a second person (Bea for "bea"), signed in with the
     token "dev:bea" (hub/verify/authkit.tsx), for checks that need two people at once. */
  const open = async (as) => {
    const context = await b.newContext({
      viewport: opts.phone ? { width: 390, height: 844 } : { width: 1365, height: 900 },
      deviceScaleFactor: opts.phone ? 2 : 1,
      hasTouch: !!opts.phone,
      isMobile: !!opts.phone,
      colorScheme: opts.dark ? 'dark' : 'light',
    });
    // Atlas starts light whatever the system says (src/lib/theme.tsx): pick dark the way a person does.
    if (opts.dark) await context.addInitScript(() => localStorage.setItem('atlas.theme', 'dark'));
    if (as) await context.addInitScript((name) => sessionStorage.setItem('atlas.verify.as', name), as);
    const page = await context.newPage();
    const who = as ? `${as}: ` : '';
    page.on('pageerror', (e) => errors.push(who + String(e)));
    page.on('console', (m) => m.type() === 'error' && errors.push(who + m.text()));
    return page;
  };
  const page = await open(null);
  return { b, page, errors, open };
}

/** Waits for the app to settle: no loading skeletons and no network for a moment. */
async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  // Pages show "Loading…" or "Opening doc…" while their first query or lazy chunk is on its way.
  await page.getByText(/^(Loading|Opening)\b.*…$/).first().waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(400);
}

function evidencePath(name) {
  fs.mkdirSync(evidence, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(evidence, `${stamp}-${name.replace(/[^a-z0-9-]+/gi, '-')}.png`);
}

async function capture(s, route, opts = {}) {
  const { b, page, errors } = await browser(s, opts);
  try {
    const url = new URL(route, s.url);
    if (opts.signedOut) url.searchParams.set('out', '');
    await page.goto(url.href);
    await settle(page);
    const file = evidencePath(opts.name ?? (route.split('/').filter(Boolean).slice(-1)[0] || 'home'));
    await page.screenshot({ path: file, fullPage: false });
    if (!opts.quiet) console.log(JSON.stringify({ screenshot: file, url: page.url(), title: await page.title(), consoleErrors: errors }, null, 2));
    return file;
  } finally {
    await b.close();
  }
}

async function run(script, { strict = false } = {}) {
  const s = read();
  if (!s || !alive(s.pid)) fail('no running instance (run up)');
  const mod = await import(path.resolve(script));
  const { b, page, errors, open } = await browser(s, { phone: flags.has('--phone'), dark: flags.has('--dark'), gpu: flags.has('--gpu') });
  const shots = [];
  try {
    await mod.default({
      page,
      state: s,
      url: (route) => new URL(route, s.url).href,
      settle: () => settle(page),
      // A journey that opens more tabs passes the one to shoot.
      shot: async (name, tab = page) => {
        const file = evidencePath(name);
        await tab.screenshot({ path: file });
        shots.push(file);
        return file;
      },
      rpc: (kind, fn, a) => rpc(s.url, kind, fn, a),
      /** A second person, `name` (lower case letters): their own page and API calls, signed in already. They
       *  are not in the workspace until a journey lets them in (rooms.createCode, then rooms.enter as them). */
      person: async (name) => {
        if (!/^[a-z]{1,20}$/.test(name)) throw new Error('person(name): lower case letters only');
        await rpc(s.url, 'mutation', 'users:ensure', {}, `dev:${name}`);
        await rpc(s.url, 'mutation', 'users:acceptTerms', { version: termsVersion() }, `dev:${name}`);
        const other = await open(name);
        return {
          page: other,
          rpc: (kind, fn, a) => rpc(s.url, kind, fn, a, `dev:${name}`),
          shot: async (label) => {
            const file = evidencePath(label);
            await other.screenshot({ path: file });
            shots.push(file);
            return file;
          },
        };
      },
    });
    if (strict && errors.length) throw new Error(`browser reported ${errors.length} console or page errors`);
    console.log(JSON.stringify({ ok: true, screenshots: shots, consoleErrors: errors }, null, 2));
  } catch (e) {
    const file = evidencePath('failure');
    await page.screenshot({ path: file }).catch(() => {});
    console.log(JSON.stringify({ ok: false, error: e.message, failureScreenshot: file, screenshots: shots, consoleErrors: errors }, null, 2));
    process.exitCode = 1;
  } finally {
    await b.close();
  }
}

async function down(quiet = false) {
  const s = read();
  if (!s) return quiet || console.log('nothing running for this checkout');
  // Only the process group this skill started: never by name.
  if (alive(s.pid)) {
    try {
      process.kill(-s.pid, 'SIGTERM');
    } catch {
      process.kill(s.pid, 'SIGTERM');
    }
    await waitFor(async () => !alive(s.pid), 10_000, 'the server to stop').catch(() => process.kill(-s.pid, 'SIGKILL'));
  }
  if (s.schema && !flags.has('--keep-data')) {
    const dropped = spawnSync(process.execPath, ['--import', 'tsx', path.join(skill, 'provision.mts'), DB, s.schema, '--drop'], { cwd: hub, stdio: 'inherit' });
    if (dropped.error || dropped.status !== 0) {
      console.error(JSON.stringify({ stopped: s.url, schemaDropped: false, stateKept: stateFile, evidenceKept: evidence }));
      throw new Error('Could not drop the verify schema. State kept: retry down once the local database is available.');
    }
  }
  fs.rmSync(stateFile, { force: true });
  if (!quiet) console.log(JSON.stringify({ stopped: s.url, schemaDropped: !!s.schema && !flags.has('--keep-data'), evidenceKept: evidence }, null, 2));
}

switch (command) {
  case 'up':
    await up();
    break;
  case 'doctor':
    await doctor();
    break;
  case 'dogfood': {
    if (read() && alive(read().pid)) fail('dogfood needs a fresh instance; run down first');
    if (flags.has('--preview')) fail('dogfood requires the real local API, not the design preview');
    try {
      await up();
      await run(path.join(skill, 'journeys/dogfood.mjs'), { strict: true });
    } finally {
      await down();
    }
    break;
  }
  case 'info':
    console.log(JSON.stringify(read() ?? { running: false, checkout: root, evidence }, null, 2));
    break;
  case 'shot': {
    const s = read();
    if (!s || !alive(s.pid)) fail('no running instance (run up)');
    if (!args[0]) fail('shot <route>: give a path such as /w/<id>/inbox, or a name from info.routes');
    await capture(s, s.routes?.[args[0]] ?? args[0], { name: option('--name'), phone: flags.has('--phone'), dark: flags.has('--dark'), signedOut: flags.has('--signed-out') });
    break;
  }
  case 'run':
    if (!args[0]) fail('run <script.mjs>');
    await run(args[0]);
    break;
  case 'rpc': {
    const s = read();
    if (!s || s.preview) fail('rpc needs the app instance (up without --preview)');
    console.log(JSON.stringify(await rpc(s.url, args[0], args[1], args[2] ? JSON.parse(args[2]) : {}), null, 2));
    break;
  }
  case 'down':
    await down();
    break;
  default:
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 11).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    process.exit(command ? 1 : 0);
}
