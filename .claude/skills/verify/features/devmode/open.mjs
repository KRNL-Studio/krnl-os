// Opening and closing dev mode (KOB-42): it opens, and shows, however the person asked and whatever the page
// did meanwhile. A test app on http://localhost:47311 includes @krnl/devmode's loader (bundled from
// packages/devmode/src on the fly, served by the app itself) and the overlay comes from this instance, checked
// against the hash the loader pins. Each case is a fresh tab, because the tab is what remembers.
//
//   cases: a full load with #krnl; a hash-only move; a hash-only move after closing; the shortcut, and again to
//   close; a redirect that drops the hash (after the overlay arrived, and before); the shortcut pressed on a
//   page that is about to redirect; the shortcut while a page is still loading; a page that takes dev mode's
//   element out of the document; closing forgets it for the tab;
//   a file that does not arrive, and one that does not match its hash, and asking again; a loader that sent
//   nothing before it was asked.
//
// DEVMODE_LOADER=hosted runs the same cases against the hosted /devmode.js, which is how the failures were
// reproduced: it lists the cases that fail. It has no hash to check, so the changed-file case fails there.
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { siteFor } from './journey.mjs';

const PORT = 47311;
const APP = `http://localhost:${PORT}`;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const HOSTED = process.env.DEVMODE_LOADER === 'hosted';

/** The package's prebuilt script, built the way `npm run build` builds it, with the hub's esbuild. */
async function loaderScript() {
  const { build } = createRequire(path.join(ROOT, 'hub/package.json'))('esbuild');
  const { loaderOptions } = await import(pathToFileURL(path.join(ROOT, 'packages/devmode/scripts/loader-options.mjs')).href);
  const out = await build({ ...loaderOptions, entryPoints: [path.join(ROOT, 'packages/devmode/src/script.ts')], write: false, logLevel: 'silent' });
  return out.outputFiles[0].text;
}

const KEEP_LOADING = '/keep-loading.png';
/** The overlay's address: the pinned file, or the unpinned /devmode-overlay.js the hosted loader adds. */
const OVERLAY = /\/devmode(-overlay\.js|\/v\/[^/]+\/overlay\.js)$/;

export default async ({ page: first, state, rpc, shot, url, settle }) => {
  const base = state.url;
  const site = await siteFor(rpc, state.ids.projectId, 'Test app', APP);
  const script = HOSTED ? null : await loaderScript();
  const tag = (async) =>
    HOSTED
      ? `<script src="${base}/devmode.js" data-site="${site}"${async ? ' async' : ''}></script>`
      : `<script src="/devmode-loader.js" data-site="${site}" data-origin="${base}" data-build="abc1234"${async ? ' async' : ''}></script>`;
  // Held open by the server until the test lets it go, so a page can be asked while it is still loading.
  let release = () => {};
  let held = new Promise((r) => (release = r));
  const html = (route, search) => {
    const ms = Number(new URLSearchParams(search).get('ms') ?? 0);
    const redirect = route === '/jump' ? 'location.replace("/p")' : route === '/hop' ? `setTimeout(() => location.replace("/p"), ${ms})` : '';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${route} · Test app</title>
${tag(route === '/async')}
</head><body><h1>${route}</h1><p><a href="/p2">Next page</a></p>
<script>window.__listening = true; ${redirect}</script>
${route === '/slow' ? `<img src="${KEEP_LOADING}" alt="">` : ''}
</body></html>`;
  };
  // The policy an app needs while dev mode is open is what the Dev mode page says, and nothing more: the app's
  // own scripts and styles are its own, and it has no inline script. Read from the page, so the two cannot drift.
  let appPolicy = '';
  const csp = () => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>/csp · Test app</title>
${tag(false)}
<script src="/page.js"></script>
</head><body><h1>Billing</h1><p>Your plan renews on 1 November.</p></body></html>`;
  const server = http.createServer(async (req, res) => {
    const [route, search] = req.url.split('?');
    if (route === '/devmode-loader.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      return res.end(script);
    }
    if (route === '/page.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      return res.end('window.__listening = true;');
    }
    if (route === KEEP_LOADING) {
      await held;
      res.writeHead(200, { 'content-type': 'image/gif' });
      return res.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
    }
    const policy = route === '/csp' ? { 'content-security-policy': appPolicy } : {};
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...policy });
    res.end(route === '/csp' ? csp() : html(route, search ?? ''));
  });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

  await first.goto(url(`/w/${state.ids.workspaceId}/p/${state.ids.projectId}/devmode`));
  await settle();
  const shownPolicy = await first.getByRole('region', { name: 'Content-Security-Policy' }).locator('code').first().textContent();
  appPolicy = [
    "default-src 'self'",
    ...shownPolicy.split('\n').map((line) => {
      const [directive, ...values] = line.split(' ');
      return `${directive} ${[...new Set(["'self'", ...values])].join(' ')}`;
    }),
  ].join('; ');

  const ctx = first.context();
  const fails = [];
  const check = (ok, what) => {
    if (!ok) fails.push(what);
  };
  const bar = (t) => t.getByRole('toolbar', { name: 'KRNL OS dev mode' });
  /** Shown, as a person would see it: in the page, displayed, with a size. */
  const shown = async (t, ms = 6000) => {
    try {
      await bar(t).waitFor({ state: 'visible', timeout: ms });
      return true;
    } catch {
      return false;
    }
  };
  const hidden = async (t, ms = 1500) => {
    try {
      await bar(t).waitFor({ state: 'hidden', timeout: ms });
      return true;
    } catch {
      return false;
    }
  };
  const remembered = (t) => t.evaluate(() => sessionStorage.getItem('krnl.devmode'));
  const KEY = 'Alt+Shift+K';
  /** A fresh tab for one case, closed after it. */
  const tab = async (name, run) => {
    const t = await ctx.newPage();
    const asked = [];
    // The hosted loader is itself a file from KRNL OS; the package's is the app's own.
    t.on('request', (r) => r.url().startsWith(base) && !(HOSTED && r.url() === `${base}/devmode.js`) && asked.push(r.url()));
    t.on('pageerror', (e) => fails.push(`${name}: page error ${e}`));
    try {
      await run(t, (ok, what) => check(ok, `${name}: ${what}`), asked);
    } catch (e) {
      const blocked = await t.evaluate(() => window.__violations ?? []).catch(() => []);
      fails.push(`${name}: ${String(e.message ?? e).split('\n').slice(0, 3).join(' ')}${blocked.length ? ` (blocked by the policy: ${blocked.join('; ')})` : ''}`);
      await shot(`devmode-open-failed-${fails.length}`, t).catch(() => {});
    } finally {
      await t.close();
    }
  };
  const ready = (t) => t.waitForFunction(() => window.__listening === true);

  try {
    await tab('full load with #krnl', async (t, ok) => {
      await t.goto(`${APP}/p#krnl`);
      ok(await shown(t), 'dev mode did not show');
      ok((await remembered(t)) === site, 'the tab does not remember it');
      await shot('devmode-open-1-full-load', t);
    });

    await tab('an async script, as a copied file is often included', async (t, ok) => {
      await t.goto(`${APP}/async#krnl`);
      ok(await shown(t), 'dev mode did not show');
    });

    await tab('hash-only move to #krnl', async (t, ok, asked) => {
      await t.goto(`${APP}/p`);
      await ready(t);
      // Asked for nothing, so far: nothing on the page and nothing sent to KRNL OS.
      ok((await t.locator('krnl-devmode').count()) === 0, 'dev mode was on the page before it was asked for');
      ok(asked.length === 0, `the loader sent ${asked.join(', ')} before it was asked`);
      ok((await remembered(t)) === null, 'the loader wrote to the tab before it was asked');
      await t.evaluate(() => {
        location.hash = '#krnl';
      });
      ok(await shown(t), 'dev mode did not show');
    });

    await tab('hash-only move to #krnl after closing it', async (t, ok) => {
      await t.goto(`${APP}/p#krnl`);
      ok(await shown(t), 'dev mode did not show to start with');
      await bar(t).getByRole('button', { name: /Close dev mode/ }).click();
      ok(await hidden(t), 'Close did not hide it');
      ok((await remembered(t)) === null, 'closing it from its bar did not make the tab forget it');
      await t.evaluate(() => {
        location.hash = '#elsewhere';
      });
      await t.evaluate(() => {
        location.hash = '#krnl';
      });
      ok(await shown(t), 'the address changing to #krnl after closing did not show it');
      await shot('devmode-open-2-hash-after-close', t);
    });

    await tab('the shortcut, and again to close', async (t, ok) => {
      await t.goto(`${APP}/p`);
      await ready(t);
      await t.keyboard.press(KEY);
      ok(await shown(t), 'the shortcut did not show it');
      await t.keyboard.press(KEY);
      ok(await hidden(t), 'the shortcut again did not hide it');
      ok((await remembered(t)) === null, 'hiding it with the shortcut did not make the tab forget it');
      await t.keyboard.press(KEY);
      ok(await shown(t), 'the shortcut a third time did not show it again');
    });

    await tab('the shortcut while the page is still loading', async (t, ok) => {
      held = new Promise((r) => (release = r));
      // domcontentloaded, not load: the picture on this page is still on its way.
      await t.goto(`${APP}/slow`, { waitUntil: 'domcontentloaded' });
      await ready(t);
      await t.keyboard.press(KEY);
      ok(await shown(t), 'the shortcut during the load did not show it');
      release();
    });

    await tab('the shortcut right after following a link', async (t, ok) => {
      await t.goto(`${APP}/p`);
      await Promise.all([t.waitForURL(`${APP}/p2`, { waitUntil: 'commit' }), t.getByRole('link', { name: 'Next page' }).click()]);
      await ready(t);
      await t.keyboard.press(KEY);
      ok(await shown(t), 'the shortcut on the next page did not show it');
    });

    await tab('a redirect that drops the hash, after the overlay arrived', async (t, ok) => {
      await t.goto(`${APP}/hop?ms=2500#krnl`);
      ok(await shown(t), 'dev mode did not show before the redirect');
      await t.waitForURL(`${APP}/p`);
      ok(new URL(t.url()).hash === '', 'the redirect kept the hash, so it tests nothing');
      ok(await shown(t), 'dev mode did not show after the redirect dropped #krnl');
      await shot('devmode-open-3-after-redirect', t);
    });

    await tab('a redirect that drops the hash, before the overlay arrived', async (t, ok) => {
      await t.goto(`${APP}/jump#krnl`);
      await t.waitForURL(`${APP}/p`);
      ok(await shown(t), 'dev mode did not show after the redirect dropped #krnl');
    });

    await tab('the shortcut on a page that is about to redirect', async (t, ok) => {
      await t.goto(`${APP}/hop?ms=2500`);
      await ready(t);
      await t.keyboard.press(KEY);
      await t.waitForURL(`${APP}/p`);
      ok(await shown(t), 'what was asked for before the redirect was lost');
    });

    await tab('a page that takes dev mode out of the document', async (t, ok) => {
      // A framework that rebuilds the document (a redirect in a single-page app, a hydration) takes dev mode's element
      // with it. The old overlay stayed "open" with nothing on the page, and nothing could bring it back.
      await t.goto(`${APP}/p#krnl`);
      ok(await shown(t), 'dev mode did not show to start with');
      await t.evaluate(() => document.querySelector('krnl-devmode').remove());
      ok(!(await shown(t, 500)), 'removing its element did not remove it');
      await t.keyboard.press(KEY);
      ok(await shown(t), 'the shortcut did not bring it back');
      await t.evaluate(() => document.querySelector('krnl-devmode').remove());
      await t.evaluate(() => {
        location.hash = '#elsewhere';
      });
      await t.evaluate(() => {
        location.hash = '#krnl';
      });
      ok(await shown(t), 'the address changing to #krnl did not bring it back');
    });

    await tab('closing it forgets it for this tab', async (t, ok) => {
      await t.goto(`${APP}/p`);
      await ready(t);
      await t.keyboard.press(KEY);
      ok(await shown(t), 'the shortcut did not show it');
      // Open in this tab: the next page of the tab has it open too.
      await Promise.all([t.waitForURL(`${APP}/p2`), t.getByRole('link', { name: 'Next page' }).click()]);
      ok(await shown(t), 'a tab that had dev mode open did not have it on the next page');
      await bar(t).getByRole('button', { name: /Close dev mode/ }).click();
      ok(await hidden(t), 'Close did not hide it');
      await t.goto(`${APP}/p`);
      await ready(t);
      ok(!(await shown(t, 1500)), 'dev mode came back on a page of a tab that had closed it');
      ok((await t.locator('krnl-devmode').count()) === 0, 'dev mode was added to a page of a tab that had closed it');
    });

    await tab('a file that does not arrive, and asking again', async (t, ok) => {
      await t.route(OVERLAY, (route) => route.abort());
      await t.goto(`${APP}/p`);
      await ready(t);
      await t.keyboard.press(KEY);
      ok(!(await shown(t, 1500)), 'dev mode showed with the file blocked');
      ok((await remembered(t)) === null, 'a file that never arrived is remembered');
      ok(await t.evaluate(() => window.__krnlDevmode === undefined), 'the failed attempt left its config on the page');
      await t.unroute(OVERLAY);
      await t.keyboard.press(KEY);
      ok(await shown(t), 'asking again after the file failed did not show it');
    });

    await tab('a file that does not match its hash is not run', async (t, ok) => {
      const seen = [];
      t.on('console', (m) => seen.push(m.text()));
      await t.route(OVERLAY, async (route) => {
        const real = await route.fetch();
        // Not kept by the browser's cache, which would hand the changed file to the next ask as well.
        await route.fulfill({ response: real, body: `${await real.text()}\nwindow.__ranChanged = true;`, headers: { ...real.headers(), 'cache-control': 'no-store' } });
      });
      await t.goto(`${APP}/p`);
      await ready(t);
      await t.keyboard.press(KEY);
      ok(!(await shown(t, 1500)), 'dev mode showed from a file that changed');
      ok(await t.evaluate(() => window.__ranChanged === undefined), 'a changed file ran');
      ok(seen.some((l) => /integrity|digest/i.test(l)), `no integrity error in the console: ${seen.join(' | ')}`);
      ok((await remembered(t)) === null, 'a refused file is remembered');
      await t.unroute(OVERLAY);
      await t.keyboard.press(KEY);
      ok(await shown(t), 'asking again after the browser refused the file did not show it');
    });

    await tab('an app that sets the Content-Security-Policy the Dev mode page gives', async (t, ok) => {
      await t.addInitScript(() => {
        window.__violations = [];
        document.addEventListener('securitypolicyviolation', (e) => window.__violations.push(`${e.violatedDirective} ${e.blockedURI}`));
      });
      await t.goto(`${APP}/csp#krnl`);
      ok(await shown(t), 'dev mode did not show');
      const connect = t.frameLocator('iframe[title="KRNL OS dev mode"]').getByRole('button', { name: 'Connect to KRNL OS' });
      await connect.waitFor({ timeout: 15_000 });
      const [popup] = await Promise.all([t.waitForEvent('popup'), connect.click()]);
      await popup.getByRole('button', { name: 'Connect', exact: true }).click();
      await bar(t).getByText('LAU · Verify Owner').waitFor({ timeout: 15_000 });
      // The whole way to an issue: pin mode, a click, a note, Enter (the page's picture is taken for it).
      await t.locator('h1').click();
      await t.keyboard.press('Alt+Shift+P');
      await t.locator('h1').hover();
      await t.locator('h1').click();
      const note = t.getByRole('textbox', { name: 'What is wrong here?' });
      await note.waitFor();
      await note.fill('The heading is the wrong size.');
      await shot('devmode-open-4-policy', t);
      await note.press('Enter');
      await t.getByRole('status').filter({ hasText: /LAU-\d+ added/ }).waitFor({ timeout: 30_000 });
      const violations = await t.evaluate(() => window.__violations);
      ok(violations.length === 0, `the policy blocked: ${violations.join('; ')}`);
    });
  } finally {
    release();
    server.close();
  }
  if (fails.length) {
    throw new Error(`${HOSTED ? '(hosted loader) ' : ''}${fails.length} failed:\n  ${fails.join('\n  ')}`);
  }
};
