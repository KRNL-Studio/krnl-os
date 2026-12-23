import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { parseArgs, run } from './cloud-smoke.mjs';

const DOMAIN = 'krnlcloud.test';
const DASHBOARD = `app.${DOMAIN}`;
const FOOTER = '<footer><a href="/pricing">Pricing</a><a href="/terms">Terms</a><a href="/privacy">Privacy</a><a href="/refunds">Refunds and cancelling</a><a href="/contact">Contact</a><a href="/security">Security</a><a href="/dpa">DPA</a></footer>';

// A stand-in for the control plane, answering the way krnl-cloud does. `change` edits one answer.
function fakeControlPlane(t, change = () => {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ host: req.headers.host, path: req.url, auth: req.headers.authorization, cookie: req.headers.cookie });
    let answer;
    if (req.headers.host === DASHBOARD && req.url === '/healthz') {
      answer = {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        body: JSON.stringify({ ok: true, ready: true, database: 'ok', service: 'krnl-cloud', version: '0.1.0', commit: 'abc1234def' }),
      };
    } else if (req.headers.host === DASHBOARD && req.url === '/') {
      answer = {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'same-origin',
          'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
        },
        body: '<a href="/signup?plan=solo">Start with Solo</a><a href="/signup?plan=team">Start with Team</a><p><a href="/login">Sign in</a></p>' + FOOTER,
      };
    } else if (req.headers.host === DASHBOARD && req.url === '/login') {
      const to = new URL('https://api.workos.com/user_management/authorize');
      to.searchParams.set('client_id', 'client_fixture');
      to.searchParams.set('redirect_uri', `https://${DASHBOARD}/auth/callback`);
      to.searchParams.set('code_challenge_method', 'S256');
      answer = {
        status: 303,
        headers: { location: to.href, 'set-cookie': '__Host-krnl_cloud_flow=x; Path=/; Secure; HttpOnly; SameSite=Lax' },
        body: '',
      };
    } else if (req.headers.host === DASHBOARD && req.url === '/api/operator/ops') {
      answer = { status: 401, headers: {}, body: '' };
    } else {
      answer = { status: 404, headers: { 'cache-control': 'no-store' }, body: 'Workspace not found.' };
    }
    change(req, answer);
    res.writeHead(answer.status, answer.headers);
    res.end(answer.body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => server.close());
      resolve({ connect: `127.0.0.1:${server.address().port}`, seen });
    });
  });
}

function options(connect, extra = {}) {
  return { domain: DOMAIN, commit: null, connect, signIn: true, json: false, ...extra };
}

test('a healthy control plane passes every check, with public requests only', async (t) => {
  const server = await fakeControlPlane(t);
  const results = await run(options(server.connect, { commit: 'abc1234' }));
  assert.deepEqual(results.filter((r) => !r.ok), []);
  assert.deepEqual(results.map((r) => r.name), [
    'health', 'dashboard page', 'sign-in hands over to WorkOS', 'operator routes need a token', 'unknown workspace host',
  ]);
  assert.ok(server.seen.every((r) => r.auth === undefined && r.cookie === undefined));
  const stranger = server.seen.filter((r) => r.host !== DASHBOARD);
  assert.equal(stranger.length, 2);
  assert.match(stranger[0].host, /^smoke-[0-9a-f]{12}\.krnlcloud\.test$/);
});

test('--skip-sign-in leaves the sign-in attempt out', async (t) => {
  const server = await fakeControlPlane(t);
  const results = await run(options(server.connect, { signIn: false }));
  assert.ok(results.every((r) => r.ok));
  assert.ok(!server.seen.some((r) => r.path === '/login'));
});

test('each fault fails its own check', async (t) => {
  const faults = [
    ['health', (req, a) => req.url === '/healthz' && req.headers.host === DASHBOARD && Object.assign(a, { status: 503 })],
    ['health', (req, a) => req.url === '/healthz' && (a.body = a.body.replace('krnl-cloud', 'krnl-serve'))],
    // A workspace host must not answer with any health of its own for a slug no one holds.
    ['unknown workspace host', (req, a) => req.url === '/healthz' && req.headers.host !== DASHBOARD && (a.status = 200)],
    ['dashboard page', (req, a) => req.url === '/' && req.headers.host === DASHBOARD && delete a.headers['content-security-policy']],
    ['dashboard page', (req, a) => req.url === '/' && req.headers.host === DASHBOARD && (a.body = a.body.replace(FOOTER, ''))],
    ['sign-in hands over to WorkOS', (req, a) => req.url === '/login' && (a.headers.location = 'https://example.test/')],
    ['operator routes need a token', (req, a) => req.url === '/api/operator/ops' && Object.assign(a, { status: 200, body: '{"workspaces":[]}' })],
    ['unknown workspace host', (req, a) => req.headers.host !== DASHBOARD && Object.assign(a, { status: 200, body: 'hello' })],
  ];
  for (const [name, change] of faults) {
    const server = await fakeControlPlane(t, change);
    const failed = (await run(options(server.connect))).filter((r) => !r.ok).map((r) => r.name);
    assert.deepEqual(failed, [name], name);
  }
});

test('the signed-out page offers both plans', async (t) => {
  for (const plan of ['Solo', 'Team']) {
    const server = await fakeControlPlane(t, (req, a) => {
      if (req.url === '/' && req.headers.host === DASHBOARD) a.body = a.body.replace(`Start with ${plan}`, '');
    });
    const failed = (await run(options(server.connect))).filter((r) => !r.ok).map((r) => r.name);
    assert.deepEqual(failed, ['dashboard page']);
  }
});

test('a different running commit fails the health check', async (t) => {
  const server = await fakeControlPlane(t);
  const [health] = await run(options(server.connect, { commit: 'fff0000' }));
  assert.equal(health.ok, false);
  assert.match(health.detail, /expected fff0000/);
});

test('a short running commit does not match a longer expected one', async (t) => {
  const server = await fakeControlPlane(t, (req, answer) => {
    if (req.url === '/healthz') answer.body = answer.body.replace('abc1234def', 'abc12');
  });
  const [health] = await run(options(server.connect, { commit: 'abc1234' }));
  assert.equal(health.ok, false);
  assert.match(health.detail, /running commit "abc12", expected abc1234/);
});

test('an unreachable control plane fails rather than hangs', async () => {
  const results = await run(options('127.0.0.1:9'));
  assert.ok(results.length > 0 && results.every((r) => !r.ok));
});

test('arguments are checked', () => {
  assert.equal(parseArgs([]).domain, 'krnlcloud.app');
  assert.equal(parseArgs(['--connect', '[::1]:8080']).connect, '[::1]:8080');
  for (const bad of [['--domain', 'Bad_Domain'], ['--connect', 'nope'], ['--commit', 'xyz'], ['--domain'], ['--wat']]) {
    assert.throws(() => parseArgs(bad), undefined, bad.join(' '));
  }
});
