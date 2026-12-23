#!/usr/bin/env node
/*
 * Check that a built or deployed KRNL OS site serves what people and agents need.
 *
 *   node scripts/smoke.mjs                          # serves the built dist/ with vite preview
 *   node scripts/smoke.mjs https://os.krnl.studio
 *   node scripts/smoke.mjs https://os.krnl.studio --kit   # only the signed agent kit
 *
 * It fetches the home page, a deep link to the app, the favicon, the board engine and the
 * agent setup files, and checks that the app bundle was built with the live update
 * client. Against a deployed site it also checks the API answers and that the
 * agent kit is signed and matches the files served. Exits non-zero if any check fails.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const KIT_ONLY = process.argv.includes('--kit');
let site = process.argv.slice(2).find((a) => !a.startsWith('--'))?.replace(/\/+$/, '');
let preview;

if (!site) {
  const port = 4199;
  site = `http://127.0.0.1:${port}`;
  const root = path.resolve(here, '..');
  preview = spawn(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js'), 'preview', '--config', 'vite.desktop.config.ts', '--outDir', 'dist', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  await waitFor(site);
}

const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
};

async function get(pathname) {
  const res = await fetch(site + pathname, { redirect: 'follow' });
  return { status: res.status, type: res.headers.get('content-type') ?? '', body: await res.text() };
}

/** What every device's runner checks before updating itself (scripts/kit-sign.mjs, at deploy). */
async function checkKit() {
  const { signedManifest } = await import('../public/agent/atlas-kit.mjs');
  const kit = await signedManifest({ url: site }).catch((e) => ({ error: e.message }));
  check(!kit.error, `/agent/kit.json is signed with the pinned key${kit.error ? ` (${kit.error})` : ''}`);
  for (const [file, hash] of Object.entries(kit.files ?? {})) {
    const body = Buffer.from(await (await fetch(`${site}/agent/${file}`, { cache: 'no-store' })).arrayBuffer());
    check(createHash('sha256').update(body).digest('hex') === hash, `/agent/${file} matches kit.json`);
  }
}

/** Every released dev mode overlay is served as committed (src/devmode/releases.json): apps pin its hash. */
async function checkDevmodeOverlays() {
  const { versions } = JSON.parse(fs.readFileSync(path.resolve(here, '../src/devmode/releases.json'), 'utf8'));
  for (const [version, { integrity }] of Object.entries(versions)) {
    const res = await fetch(`${site}/devmode/v/${version}/overlay.js`, { cache: 'no-store' });
    const body = Buffer.from(await res.arrayBuffer());
    check(res.status === 200 && /javascript/.test(res.headers.get('content-type') ?? ''), `/devmode/v/${version}/overlay.js is served as JavaScript`);
    check(`sha384-${createHash('sha384').update(body).digest('base64')}` === integrity, `/devmode/v/${version}/overlay.js is the released file (its sha384 matches the manifest)`);
    if (!preview) {
      check(/immutable/.test(res.headers.get('cache-control') ?? '') && /max-age=31536000/.test(res.headers.get('cache-control') ?? ''), `/devmode/v/${version}/overlay.js is cached for a year, immutable`);
      check(res.headers.get('access-control-allow-origin') === '*', `/devmode/v/${version}/overlay.js can be added with crossorigin="anonymous"`);
    }
  }
  // A version that was never released is a 404 nobody caches, not the app shell cached for a year
  // when served by krnl-serve.
  if (!preview) {
    const missing = await fetch(`${site}/devmode/v/0.0.0/overlay.js`, { cache: 'no-store' });
    check(missing.status === 404 && !/immutable/.test(missing.headers.get('cache-control') ?? ''), '/devmode/v/0.0.0/overlay.js (never released) is a 404 that is not cached');
    const head = await fetch(`${site}/devmode/v/0.0.0/overlay.js`, { method: 'HEAD', cache: 'no-store' });
    check(head.status === 404 && head.headers.get('cache-control') === 'no-store', 'HEAD /devmode/v/0.0.0/overlay.js is the same uncached 404');
  }
}

/** The security headers a deployed site sends. */
async function checkHeaders() {
  const header = async (pathname, name) => (await fetch(site + pathname, { redirect: 'manual' })).headers.get(name);
  const policy = (await header('/', 'content-security-policy')) ?? '';
  check(/(^|; )script-src 'self'(;|$)/.test(policy) && !/unsafe-(inline|eval)/.test(policy.replace(/style-src [^;]*/, '')), "/ has a Content-Security-Policy with script-src 'self' and no inline or eval scripts");
  check(policy.includes("connect-src 'self'") && policy.includes("frame-ancestors 'self'"), '/ lets the app reach the core and be framed by itself only');
  check((await header('/', 'strict-transport-security')) === 'max-age=31536000; includeSubDomains', '/ has Strict-Transport-Security with includeSubDomains and no preload');
  check((await header('/', 'x-content-type-options')) === 'nosniff', '/ has X-Content-Type-Options: nosniff');
  check((await header('/', 'referrer-policy')) === 'strict-origin-when-cross-origin', '/ has Referrer-Policy: strict-origin-when-cross-origin');
  check(/camera=\(\)/.test((await header('/', 'permissions-policy')) ?? ''), '/ has a restrictive Permissions-Policy');
  for (const page of ['/', '/w/smoke-check/inbox', '/agent/join.html', '/canvas/index.html']) {
    const origin = await header(page, 'access-control-allow-origin');
    check(origin !== '*', `${page} is not readable by any site (access-control-allow-origin is ${origin ?? 'absent'})`);
  }
  // Their functions send a narrower policy of their own; a second one would be enforced as well.
  const frame = await header('/api/devmode/frame?site=smoke-check', 'content-security-policy');
  check(frame === "default-src 'none'; frame-ancestors 'none'", `/api/devmode/frame sends only its own policy (${frame})`);
}

async function checkSite() {
  const scriptsOf = (body) => [...body.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map((m) => m[1]);
  // The site's Content-Security-Policy allows scripts from itself only (shared/securityHeaders.ts).
  const inline = (body) => /<script(?![^>]*\ssrc=)[^>]*>/i.test(body);

  const home = await get('/');
  check(home.status === 200 && /<h1[ >]/.test(home.body), '/ serves the home page with its first screen in the HTML');
  check(scriptsOf(home.body).some((src) => /\/home-[\w-]+\.js$/.test(src)), 'the home page links its own script');
  check(!inline(home.body), 'the home page has no inline script');
  for (const src of scriptsOf(home.body)) {
    const js = await get(new URL(src, site).pathname);
    check(js.status === 200 && /javascript/.test(js.type), `${src} loads as JavaScript`);
  }

  const deep = await get('/w/smoke-check/inbox');
  check(deep.status === 200 && deep.body.includes('<div id="root"></div>'), 'a deep link falls back to the app shell');

  const scripts = scriptsOf(deep.body);
  check(scripts.length > 0, 'the app shell links its bundle');
  check(!inline(deep.body), 'the app shell has no inline script');
  let bundle = '';
  for (const src of scripts) {
    const js = await get(src.startsWith('http') ? new URL(src).pathname : src);
    check(js.status === 200 && /javascript/.test(js.type), `${src} loads as JavaScript`);
    bundle += js.body;
  }
  // The app boots from its own chunk (the entry can also render the home page or a legal page).
  // Read it and every chunk it imports statically, however deep: the bundler decides which shared chunk
  // holds the client, and that chunk may be imported by a chunk the boot chunk imports. A lazy `import()`
  // is not followed, so this still proves the client loads at boot.
  const staticImports = (body) => [...body.matchAll(/(?:from|import)\s*"\.\/([\w-]+\.js)"/g)].map((d) => d[1]);
  for (const m of bundle.matchAll(/boot-[\w-]+\.js/g)) {
    const js = await get(`/assets/${m[0]}`);
    check(js.status === 200 && /javascript/.test(js.type), `/assets/${m[0]} loads as JavaScript`);
    bundle += js.body;
    const seen = new Set([m[0]]);
    const queue = staticImports(js.body);
    while (queue.length > 0) {
      const dep = queue.shift();
      if (seen.has(dep)) continue;
      seen.add(dep);
      const chunk = await get(`/assets/${dep}`);
      if (chunk.status !== 200) continue;
      bundle += chunk.body;
      queue.push(...staticImports(chunk.body));
    }
    break;
  }
  check(bundle.includes('/realtime/v1'), 'the bundle includes the core live update client');

  await checkDevmodeOverlays();

  const favicon = await get('/favicon.svg');
  check(favicon.status === 200 && favicon.body.includes('<svg'), '/favicon.svg');

  const canvas = await get('/canvas/index.html');
  check(canvas.status === 200 && !canvas.body.includes('<div id="root">'), '/canvas/ serves the board engine, not the app shell');

  for (const file of ['setup.sh', 'setup.ps1', 'install.sh', 'update.sh', 'atlas-runner.mjs', 'atlas-live.mjs', 'atlas-push.mjs', 'atlas-hook.mjs', 'atlas-feed.mjs', 'atlas-watch.mjs', 'atlas-mcp.mjs', 'atlas-mcp-register.mjs', 'atlas-tools.mjs', 'atlas-knowledge.mjs', 'atlas-history.mjs', 'atlas-redact.mjs', 'atlas-history-label.mjs', 'atlas-kit.mjs', 'atlas-kit-recover.mjs']) {
    const r = await get(`/agent/${file}`);
    check(r.status === 200 && !r.body.includes('<div id="root">'), `/agent/${file} is served as a file`);
  }
  if (!preview) {
    await checkHeaders();
    // A deployed site: the API is served next to it.
    const health = await get('/api/health');
    check(health.status === 200 && health.body.includes('"ok":true'), '/api/health answers');
    check(/"commit":"[0-9a-f]{7,40}(-dirty)?"/.test(health.body), '/api/health says which commit is live');
    // After a deploy, an old tab asks for files that are gone. The shell with a year's cache would keep it broken.
    const gone = await fetch(`${site}/assets/smoke-missing-${Date.now()}.js`);
    check(gone.status === 404 && /no-store/.test(gone.headers.get('cache-control') ?? ''), 'a missing /assets file is a 404 that is not cached, not the app shell');
    const goneHead = await fetch(`${site}/assets/smoke-missing-${Date.now()}.js`, { method: 'HEAD' });
    check(goneHead.status === 404 && goneHead.headers.get('cache-control') === 'no-store', 'HEAD for a missing /assets file is the same uncached 404');
    await checkKit();
  }
}

try {
  await (KIT_ONLY ? checkKit() : checkSite());
} catch (err) {
  check(false, `could not reach ${site}: ${err.message}`);
} finally {
  preview?.kill();
}

if (failures.length) {
  console.error(`\n${failures.length} check${failures.length === 1 ? '' : 's'} failed on ${site}`);
  process.exit(1);
}
console.log(`\nAll checks passed on ${site}`);
process.exit(0);

async function waitFor(url) {
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(url);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`vite preview did not start at ${url}`);
}
