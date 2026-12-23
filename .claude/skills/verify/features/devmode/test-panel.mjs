// Dev mode's Test panel, cross-site: a test app on http://localhost:47311 mounts the real
// @krnl/devmode (packages/devmode, bundled on the fly) at /krnl-devmode, and checks KRNL OS's passes
// against this instance's /.well-known/devmode-jwks.json. Connect, open Test, sign in as a test
// identity (the app shows who), run a scenario, check access, and see an app with no handler.
// Works at desktop width and with --phone (taps, everything on screen, no sideways scroll).
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { siteFor } from './journey.mjs';

const PORT = 47311;
const APP = `http://localhost:${PORT}`;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

/** The package as an app would install it, built from its source with the hub's jose. */
async function loadPackage() {
  const { build } = createRequire(path.join(ROOT, 'hub/package.json'))('esbuild');
  const out = await build({
    entryPoints: [path.join(ROOT, 'packages/devmode/src/index.ts')],
    bundle: true, platform: 'node', format: 'esm', target: 'node20', write: false, logLevel: 'silent',
    nodePaths: [path.join(ROOT, 'hub/node_modules')],
  });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-devmode-')), 'index.mjs');
  fs.writeFileSync(file, out.outputFiles[0].text);
  return import(pathToFileURL(file).href);
}

const LABELS = { test_new: 'New user', test_paid: 'Paid user', test_admin: 'Admin' };

function page(base, site, route, who, stories, mount) {
  const name = who ? LABELS[who] ?? who : null;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stories · Test app</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; background: #f6f5f2; color: #222; }
  header { display: flex; justify-content: space-between; gap: 12px; background: #222; color: #fff; padding: 14px 20px; }
  main { max-width: 640px; margin: 24px auto; padding: 20px; background: #fff; border-radius: 12px; }
  nav a { margin-right: 12px; }
</style>
<script src="${base}/devmode.js" data-site="${site}"${mount ? ` data-mount="${mount}"` : ''} async></script>
</head><body>
<header><strong>Test app</strong><span id="who">${name ? `Signed in as ${name}` : 'Signed out'}</span></header>
<main>
  <nav><a href="/">Home</a><a href="/app">App</a><a href="/admin">Admin</a></nav>
  <h1>${route === '/admin' ? 'Admin' : route === '/app' ? 'Your stories' : 'Home'}</h1>
  <p id="stories">${who ? `${stories} ${stories === 1 ? 'story' : 'stories'}` : 'Sign in to write stories.'}</p>
</main>
</body></html>`;
}

export default async ({ page: tab, state, shot, rpc }) => {
  const touch = await tab.evaluate(() => matchMedia('(pointer: coarse)').matches);
  const press = (loc) => (touch ? loc.tap() : loc.click());
  const { createDevmodeHandler } = await loadPackage();
  const site = await siteFor(rpc, state.ids.projectId, 'Test app', APP);
  const stories = new Map();
  const handled = [];
  // The proxy rewrites Host to the core's loopback port. Ask it for that issuer
  // independently of the pass, and keep fetching the public keys through the proxy.
  const jwksUrl = `${state.url}/.well-known/devmode-jwks.json`;
  const issuer = (await fetch(jwksUrl)).headers.get('x-verify-issuer');
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(issuer)) throw new Error('Missing verify issuer');
  const devmode = createDevmodeHandler({
    origin: APP,
    site,
    krnl: { issuer, jwksUrl },
    identities: [
      { id: 'test_new', label: 'New user', description: 'Signed up today, nothing written yet' },
      { id: 'test_paid', label: 'Paid user', description: 'Pro plan' },
      { id: 'test_admin', label: 'Admin' },
    ],
    isTestAccount: (id) => id in LABELS,
    signInAs: async (account) => [['set-cookie', `app_session=${account.id}; Path=/; HttpOnly; SameSite=Lax`]],
    scenarios: [
      { id: 'reset', label: 'Reset to scratch', description: 'No stories', run: async (a) => void stories.set(a.id, 0) },
      { id: 'story', label: 'Has a story', description: 'One finished story', run: async (a) => void stories.set(a.id, 1) },
    ],
    access: {
      pages: ['/', '/app', '/admin'],
      expect: (identity, p) => (p === '/' || (identity && p === '/app') || identity?.id === 'test_admin' ? 'allow' : 'deny'),
      sessionFor: (account) => ({ cookie: `app_session=${account.id}` }),
    },
    // Node may try ::1 for localhost; the app listens on 127.0.0.1.
    fetch: (u, init) => fetch(String(u).replace('//localhost:', '//127.0.0.1:'), init),
  });

  const server = http.createServer(async (req, res) => {
    const who = /app_session=(\w+)/.exec(req.headers.cookie ?? '')?.[1] ?? null;
    const route = req.url.split('?')[0];
    if (route.startsWith('/krnl-devmode')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const headers = new Headers(Object.entries(req.headers).filter(([, v]) => typeof v === 'string'));
      const body = req.method === 'GET' ? undefined : Buffer.concat(chunks);
      const answer = await devmode(new Request(`${APP}${req.url}`, { method: req.method, headers, body }));
      handled.push({ method: req.method, route, status: answer.status });
      const out = Object.fromEntries(answer.headers);
      delete out['set-cookie'];
      res.writeHead(answer.status, { ...out, ...(answer.headers.getSetCookie().length ? { 'set-cookie': answer.headers.getSetCookie() } : {}) });
      return res.end(Buffer.from(await answer.arrayBuffer()));
    }
    // The app's own bug, for the access check to find: /admin lets in anyone signed in.
    if ((route === '/app' || route === '/admin') && !who) {
      res.writeHead(302, { location: '/' });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page(state.url, site, route, who, stories.get(who) ?? 0, route === '/elsewhere' ? '/nowhere' : null));
  });
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  const passes = [];
  tab.on('request', (r) => {
    if (r.url().startsWith(`${APP}/krnl-devmode`)) passes.push(r.headers().authorization);
  });
  const bar = () => tab.getByRole('toolbar', { name: 'KRNL OS dev mode' });
  const panel = () => tab.getByRole('dialog', { name: 'Test as' });
  const fails = [];
  const check = (ok, what) => { if (!ok) fails.push(what); };
  const vp = tab.viewportSize();
  const onScreen = async (loc, what) => {
    const b = await loc.boundingBox();
    check(b && b.x >= 0 && b.y >= 0 && b.x + b.width <= vp.width + 0.5 && b.y + b.height <= vp.height + 0.5, `${what} off screen: ${JSON.stringify(b)}`);
  };
  const noSideways = async (what) =>
    check(await tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${what}: the page scrolls sideways`);
  const tag = touch ? 'phone' : 'desktop';

  try {
    // 1. Connect, as in journey.mjs.
    await tab.goto(`${APP}/#krnl`);
    const connect = tab.frameLocator('iframe[title="KRNL OS dev mode"]').getByRole('button', { name: 'Connect to KRNL OS' });
    await connect.waitFor({ timeout: 15_000 });
    const test = bar().getByRole('button', { name: 'Test as' });
    check(!(await test.isVisible()), 'Test shows before connecting');
    const [popup] = await Promise.all([tab.waitForEvent('popup'), press(connect)]);
    const approve = popup.getByRole('button', { name: 'Connect', exact: true });
    await approve.waitFor({ timeout: 20_000 });
    await approve.click();
    await bar().getByText('LAU · Verify Owner').waitFor({ timeout: 15_000 });

    // 2. Test: the app's identities, scenarios and access, read with a pass KRNL OS signed.
    await press(test);
    await panel().getByRole('button', { name: 'Sign in as New user' }).waitFor({ timeout: 15_000 });
    check((await test.getAttribute('aria-expanded')) === 'true', 'Test does not say it is open');
    await onScreen(panel(), 'panel');
    await noSideways('panel open');
    await shot(`devmode-test-${tag}-1-panel`);
    const claims = JSON.parse(Buffer.from(passes[0].split(' ')[1].split('.')[1], 'base64url').toString());
    check(claims.iss === issuer && claims.aud === APP && claims.site === site && claims.scope === 'devmode', `pass claims ${JSON.stringify(claims)}`);
    check(claims.exp - claims.iat === 300, `pass lives ${claims.exp - claims.iat} s`);
    check(typeof claims.jti === 'string' && claims.jti.length > 0, 'the pass has no jti');
    // The app takes each pass once: the same pass sent again is a plain 404, like no pass at all.
    const replayed = await tab.evaluate(async (authorization) => (await fetch('/krnl-devmode', { headers: { authorization } })).status, passes[0]);
    check(replayed === 404, `a pass used a second time answered ${replayed}`);
    passes.pop(); // that request was this check's, not the panel's
    const jwks = await (await fetch(jwksUrl)).json();
    check(jwks.keys?.length === 1 && !('d' in jwks.keys[0]), `key set ${JSON.stringify(jwks.keys?.map((k) => Object.keys(k)))}`);

    // 3. Sign in as New user: the page reloads as them, dev mode still open.
    await press(panel().getByRole('button', { name: 'Sign in as New user' }));
    await tab.locator('#who', { hasText: 'Signed in as New user' }).waitFor({ timeout: 15_000 });
    await bar().getByText('LAU · Verify Owner').waitFor({ timeout: 15_000 });
    const cookies = await tab.context().cookies(APP);
    check(cookies.some((c) => c.name === 'app_session' && c.value === 'test_new' && c.httpOnly), 'no app session cookie for test_new');
    await shot(`devmode-test-${tag}-2-signed-in`);

    // 4. A scenario on New user: one story, which the app then shows.
    await press(test);
    await panel().getByRole('button', { name: 'Run Has a story' }).waitFor({ timeout: 15_000 });
    await panel().getByRole('combobox', { name: 'Identity for scenarios' }).selectOption('test_new');
    await press(panel().getByRole('button', { name: 'Run Has a story' }));
    await panel().getByRole('status').filter({ hasText: 'Has a story: done for New user' }).waitFor({ timeout: 15_000 });
    check(stories.get('test_new') === 1, `stories ${JSON.stringify([...stories])}`);
    await shot(`devmode-test-${tag}-3-scenario`);
    // The app's own page agrees once it loads again.
    await tab.reload();
    await tab.locator('#stories', { hasText: '1 story' }).waitFor({ timeout: 15_000 });
    await bar().getByText('LAU · Verify Owner').waitFor({ timeout: 15_000 });
    await press(test);
    await panel().getByRole('button', { name: 'Check access' }).waitFor({ timeout: 15_000 });

    // 5. Check access: 4 ways in x 3 pages; the app's /admin bug shows as two mismatches.
    await press(panel().getByRole('button', { name: 'Check access' }));
    await panel().getByText('2 of 12 not as expected').waitFor({ timeout: 20_000 });
    const wrong = await panel().locator('.wrong li').allTextContents();
    check(
      wrong.join('|') === 'New user on /admin: should be refused, got in (200)|Paid user on /admin: should be refused, got in (200)',
      `mismatches ${JSON.stringify(wrong)}`,
    );
    check((await panel().getByRole('table', { name: 'Access by identity and page' }).locator('td.no').count()) === 2, 'grid does not mark two cells');
    await panel().getByRole('table', { name: 'Access by identity and page' }).scrollIntoViewIfNeeded();
    await onScreen(panel(), 'panel with the report');
    await noSideways('access report');
    await shot(`devmode-test-${tag}-4-access`);

    // 6. Esc closes it (Close on a phone, which has no Esc); every call to the app carried a pass.
    if (touch) await press(panel().getByRole('button', { name: 'Close' }));
    else await tab.keyboard.press('Escape');
    await panel().waitFor({ state: 'hidden' });
    check((await test.getAttribute('aria-expanded')) === 'false', 'Test still says it is open');
    check(passes.every((p) => /^Bearer ey/.test(p)), 'a call to the app went without a pass');
    check(new Set(passes).size === passes.length, 'the panel used a pass for a second call');

    // 7. An app with nothing at its mount: the panel says so, and how to set it up.
    await tab.goto(`${APP}/elsewhere#krnl`);
    await bar().getByText('LAU · Verify Owner').waitFor({ timeout: 15_000 });
    await press(test);
    await panel().getByText('This app has no dev mode at /nowhere, or it does not accept this pass.').waitFor({ timeout: 15_000 });
    check(await panel().getByText(`Mount @krnl/devmode there with site ${site}, issuer ${state.url} and origin ${APP}, exactly.`).isVisible(), 'no set-up hint');
    await onScreen(panel(), 'panel with the problem');
    await shot(`devmode-test-${tag}-5-not-set-up`);

    // 8. Disconnecting takes Test away.
    await press(bar().getByRole('button', { name: 'More' }));
    await press(tab.getByRole('menuitem', { name: 'Disconnect this browser' }));
    await bar().getByText('Not connected').waitFor({ timeout: 10_000 });
    check(!(await test.isVisible()) && !(await panel().isVisible()), 'Test still shows after disconnecting');

    check(handled.some((h) => h.route === '/krnl-devmode/check-access' && h.status === 200), `handled ${JSON.stringify(handled)}`);
    if (fails.length) throw new Error(fails.join('\n'));
  } finally {
    server.close();
  }
};
