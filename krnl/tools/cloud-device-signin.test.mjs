// From the repo root with the hub's Playwright and Chromium installed:
//   KRNL_CLOUD=krnl/target/debug/krnl-cloud node --test krnl/tools/cloud-device-signin.test.mjs
// Set SHOTS to keep screenshots. CI supplies the port of its throwaway container instead.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const { chromium } = createRequire(new URL('../../hub/package.json', import.meta.url))('@playwright/test');
const dashboard = 'https://app.krnlcloud.test';
const authkit = 'https://login.example.test/bootstrap';

async function cloudPort(t) {
  if (process.env.KRNL_CLOUD_PORT) return Number(process.env.KRNL_CLOUD_PORT);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-cloud-signin-'));
  const cloud = spawn(process.env.KRNL_CLOUD ?? 'krnl/target/debug/krnl-cloud', [], {
    env: {
      KRNL_CLOUD_LISTEN: '127.0.0.1:0',
      KRNL_CLOUD_INIT: '1',
      KRNL_CLOUD_DB_PATH: path.join(dir, 'control.db'),
      KRNL_CLOUD_DB_KEY_HEX: randomBytes(32).toString('hex'),
      KRNL_CLOUD_COOKIE_KEY_HEX: randomBytes(32).toString('hex'),
      KRNL_CLOUD_BASE_DOMAIN: 'krnlcloud.test',
      KRNL_CLOUD_CALLBACK_URL: dashboard + '/auth/callback',
      KRNL_CLOUD_LOGOUT_RETURN_URL: dashboard + '/',
      KRNL_CLOUD_WORKOS_CLIENT_ID: 'client_ciplaceholder',
      KRNL_CLOUD_WORKOS_ISSUER: 'https://api.workos.com/user_management/client_ciplaceholder',
      KRNL_WORKOS_API_KEY: 'placeholder',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (cloud.kill('SIGINT')) await once(cloud, 'exit');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for await (const line of createInterface({ input: cloud.stdout })) {
    const listening = line.match(/KRNL Cloud listening on 127\.0\.0\.1:(\d+)/);
    if (listening) return Number(listening[1]);
  }
  throw new Error('krnl-cloud exited before it listened');
}

test('the desktop sign-in form reaches AuthKit through a second host', async (t) => {
  const port = await cloudPort(t);
  const pem = execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-subj', '/CN=localhost', '-keyout', '-',
  ], { stdio: ['ignore', 'pipe', 'ignore'] });
  const visits = [];
  // Preserve the dashboard's real headers and let Chromium follow both redirects itself.
  const edge = https.createServer({ cert: pem, key: pem }, (req, res) => {
    const url = new URL(req.url, 'https://' + req.headers.host);
    if (url.origin === dashboard) {
      const upstream = http.request({
        host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers,
      }, (reply) => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      });
      upstream.on('error', (error) => res.destroy(error));
      req.pipe(upstream);
    } else if (url.origin === 'https://api.workos.com' && url.pathname === '/user_management/authorize') {
      visits.push([req.method, url.searchParams.get('provider'), req.headers.referer]);
      res.writeHead(302, { location: authkit }).end();
    } else if (url.href === authkit) {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>AuthKit sign-in fixture</h1>');
    } else {
      res.writeHead(404).end();
    }
  });
  edge.listen(0, '127.0.0.1');
  await once(edge, 'listening');
  t.after(() => edge.close());
  // All host names resolve to the local TLS server, including api.workos.com.
  const browser = await chromium.launch({
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * 127.0.0.1:' + edge.address().port],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  const shot = async (name) => {
    if (!process.env.SHOTS) return;
    await page.screenshot({ path: path.join(process.env.SHOTS, name + '.png') });
  };
  const query = new URLSearchParams({
    redirect_uri: 'http://127.0.0.1:4711/callback', device_name: 'Test Mac',
    state: randomBytes(32).toString('base64url'), code_challenge: randomBytes(32).toString('base64url'),
    code_challenge_method: 'S256',
  });
  await page.goto(dashboard + '/device/authorize?' + query);
  await shot('authorize');
  const result = Promise.race([
    page.getByRole('heading', { name: 'AuthKit sign-in fixture' }).waitFor(),
    page.waitForEvent('console', (msg) => msg.text().includes('form-action')),
  ]);
  await page.getByRole('button', { name: 'Continue to sign in' }).click();
  const blocked = await result;
  await shot(blocked ? 'blocked' : 'authkit');
  if (blocked) {
    assert.equal(visits.length, 1);
    assert.fail('Chromium blocked the redirect from api.workos.com to login.example.test under form-action');
  }
  assert.equal(page.url(), authkit);
  assert.deepEqual(visits, [['GET', 'authkit', undefined]]);
});
