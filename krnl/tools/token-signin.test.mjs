/* A person signs in to a token-mode krnl-serve from a real browser, and a page on another site cannot
   sign that browser in.

   The sign-in page is plain HTML with one form. Its Referrer-Policy decides what Origin the form's POST
   carries: under `no-referrer` Chromium sends `Origin: null`, which the core refuses, so no one could sign
   in. This drives Playwright's Chromium (hub's node_modules) against a fresh core:

     KRNL_SERVE=krnl/target/debug/krnl-serve node --test krnl/tools/token-signin.test.mjs

   SHOTS=DIR keeps a screenshot of each step there. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(repo, 'hub', 'package.json'));
const { chromium } = require('playwright');

const CORE = path.resolve(repo, process.env.KRNL_SERVE ?? 'krnl/target/debug/krnl-serve');
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
const TOKEN = crypto.randomBytes(24).toString('hex');

let work;
let core;
let other;
let browser;
let origin;
let otherOrigin;

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function startCore() {
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  const tokens = path.join(work, 'tokens.json');
  fs.writeFileSync(tokens, JSON.stringify([{ token: TOKEN, id: 'tester', name: 'Sign In Tester', email: 'tester@example.com' }]));
  // The UI is one page, so the browser has somewhere to land once it is signed in.
  const ui = path.join(work, 'ui');
  fs.mkdirSync(ui);
  fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>KRNL OS</title><h1>The app would load here</h1>');
  const args = [
    '--db', path.join(work, 'krnl.db'),
    '--key-hex', crypto.randomBytes(32).toString('hex'),
    '--listen', `127.0.0.1:${port}`,
    '--auth-mode', 'token',
    '--tokens-file', tokens,
    '--public-origin', origin,
    '--ui', ui,
    '--init',
  ];
  core = spawn(CORE, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } });
  const log = [];
  core.stderr.on('data', (c) => log.push(...c.toString().split('\n').filter(Boolean)));
  await new Promise((resolve, reject) => {
    let out = '';
    core.stdout.on('data', (c) => {
      out += c;
      if (out.split('\n').some((l) => l.startsWith('{'))) resolve();
    });
    core.once('exit', (code) => reject(new Error(`krnl-serve exited (${code}) before it listened:\n${log.slice(-20).join('\n')}`)));
  });
}

/* Another site: `localhost` is not the same site as `127.0.0.1`. Its pages post the sign-in form to the
   core with the right token, as a page trying to sign a visitor in as someone else would. */
async function startOtherSite() {
  const port = await freePort();
  otherOrigin = `http://localhost:${port}`;
  const form = `<form method="post" action="${origin}/auth/sign-in"><input name="token" value="${TOKEN}"><button>Go</button></form>`;
  const pages = {
    '/form': `<!doctype html><title>Elsewhere</title>${form}`,
    // A sandboxed frame has an opaque origin: its form carries `Origin: null` too.
    '/sandboxed': `<!doctype html><title>Elsewhere</title><iframe name="f" sandbox="allow-forms" srcdoc='${form.replaceAll("'", '&#39;')}'></iframe>`,
  };
  other = http.createServer((req, res) => {
    const page = pages[req.url];
    res.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page ?? 'not here');
  });
  await new Promise((resolve) => other.listen(port, '127.0.0.1', resolve));
}

const shot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
};

/* What the core said to the form's POST, and the headers the browser sent with it. */
async function submitted(page, submit) {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${origin}/auth/sign-in` && r.request().method() === 'POST'),
    submit(),
  ]);
  return { status: response.status(), sent: await response.request().allHeaders() };
}

before(async () => {
  assert.ok(fs.existsSync(CORE), `no krnl-serve at ${CORE}: build it with cargo build -p krnl-api --bin krnl-serve`);
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-token-signin-'));
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  await startCore();
  await startOtherSite();
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close().catch(() => {});
  // krnl-serve still writes its database on the way out (the final checkpoint), so its folder is removed only
  // once it has exited, not while it may still be writing there.
  if (core && core.exitCode === null && core.signalCode === null) {
    const exited = new Promise((resolve) => core.once('exit', resolve));
    core.kill('SIGTERM');
    await exited;
  }
  other?.close();
  if (work) fs.rmSync(work, { recursive: true, force: true });
});

test('a person signs in with their token on the sign-in page', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const first = await page.goto(`${origin}/auth/sign-in`);
  assert.equal(first.headers()['referrer-policy'], 'same-origin');
  await shot(page, '1-sign-in-page');

  // A wrong token first: the page says so, and its own form still works afterwards.
  await page.getByLabel('Access token').fill('x'.repeat(40));
  const wrong = await submitted(page, () => page.getByRole('button', { name: 'Sign in' }).click());
  assert.equal(wrong.sent.origin, origin, 'the form names its own origin');
  assert.equal(wrong.status, 401);
  await page.getByText('That token does not sign anyone in here.').waitFor();
  await shot(page, '2-wrong-token');

  await page.getByLabel('Access token').fill(TOKEN);
  const right = await submitted(page, () => page.getByRole('button', { name: 'Sign in' }).click());
  assert.equal(right.sent.origin, origin);
  assert.equal(right.sent['sec-fetch-site'], 'same-origin');
  assert.equal(right.status, 303, 'signed in and sent on to the app');
  await page.waitForURL(`${origin}/`);
  await page.getByText('The app would load here').waitFor();
  await shot(page, '3-signed-in');

  // Every cookie, not those for the origin: Playwright leaves `Secure` ones out for an http URL.
  const cookies = await context.cookies();
  const session = cookies.find((c) => c.name === 'krnl_session');
  assert.ok(session?.httpOnly, 'an HttpOnly session cookie');
  assert.ok(cookies.some((c) => c.name === 'krnl_signed_in' && c.value === '1'));

  // The session is good for what the app asks of it first: its person and a short-lived token.
  const answer = await page.evaluate(async () => {
    const res = await fetch('/api/auth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    return { status: res.status, body: await res.json() };
  });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.user.id, 'token|tester');
  assert.match(answer.body.accessToken, /^krnls1\./);
  await context.close();
});

test('a form on another site does not sign the browser in', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${otherOrigin}/form`);
  const posted = await submitted(page, () => page.getByRole('button', { name: 'Go' }).click());
  assert.equal(posted.sent['sec-fetch-site'], 'cross-site');
  assert.equal(posted.status, 403);
  await page.getByText('Sign in from this page.').waitFor();
  await shot(page, '4-refused-cross-site');
  assert.deepEqual((await context.cookies()).map((c) => c.name), []);
  await context.close();
});

test('a sandboxed frame on another site, whose Origin is null, does not sign the browser in', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${otherOrigin}/sandboxed`);
  const frame = page.frame({ name: 'f' });
  const posted = await submitted(page, () => frame.getByRole('button', { name: 'Go' }).click());
  assert.equal(posted.sent.origin, 'null');
  assert.equal(posted.status, 403);
  assert.deepEqual((await context.cookies()).map((c) => c.name), []);
  await context.close();
});
