// The security headers (shared/securityHeaders.ts): what vercel.json sends in production, what the verify
// skill's dev server sends, and the pages that must not need an inline script.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import type { ViteDevServer } from 'vite';
import {
  APP_ORIGIN,
  BASELINE_HEADERS,
  SECURITY_HEADER_NAMES,
  contentSecurityPolicy,
  ruleApplies,
  securityHeadersFor,
  vercelHeaderRules,
  WIDGET_CSP,
  WIDGET_SANDBOX_HEADERS,
  WIDGET_SANDBOX_PATH,
  type HeaderRule,
} from '../shared/securityHeaders';
import * as bridge from '../src/components/intelligent-ui/widgetBridge';
import { PINNED_CACHE_CONTROL, devmodeScripts, securityHeaders } from '../server/vite';
import { layout } from '../server/devmodeBundle';
import { latestVersion, readManifest } from '../server/devmodeRelease';

const hub = path.join(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(hub, file), 'utf8');
const vercel = JSON.parse(read('vercel.json')) as { headers: HeaderRule[] };

/** The directives of a policy, by name. */
const directives = (policy: string) => Object.fromEntries(policy.split(';').map((d) => d.trim().split(/\s+/)).map(([name, ...sources]) => [name, sources]));

test('vercel.json carries exactly the rules shared/securityHeaders.ts builds', () => {
  const expected = vercelHeaderRules();
  const have = vercel.headers.filter((rule) => rule.headers.some((h) => SECURITY_HEADER_NAMES.includes(h.key.toLowerCase())));
  expect(
    have,
    `Replace these rules in vercel.json's "headers" with:\n${JSON.stringify(expected, null, 2)}`,
  ).toEqual(expected);
});

test('no other rule sets a security header, because two values for one header would both apply', () => {
  const others = vercel.headers.filter((rule) => !vercelHeaderRules().some((r) => r.source === rule.source));
  for (const rule of others) {
    expect(rule.headers.map((h) => h.key.toLowerCase()).filter((key) => SECURITY_HEADER_NAMES.includes(key)), rule.source).toEqual([]);
  }
});

test('scripts come from this site only, and nothing else is open further than the app needs', () => {
  const policy = directives(contentSecurityPolicy());
  expect(policy['script-src']).toEqual(["'self'"]);
  for (const [name, sources] of Object.entries(policy)) {
    expect(sources, name).not.toContain("'unsafe-eval'");
    expect(sources, name).not.toContain('*');
  }
  // Only styles may be inline; pictures may come from any https address (link previews and avatars).
  expect(Object.entries(policy).filter(([, sources]) => sources.includes("'unsafe-inline'")).map(([name]) => name)).toEqual(['style-src']);
  expect(policy['img-src']).toEqual(["'self'", 'data:', 'blob:', 'https:']);
  expect(policy['media-src']).toEqual(["'self'", 'blob:', 'data:', 'https:']);
  // The one other place the app connects to is Supabase Realtime.
  expect(policy['connect-src']).toEqual(["'self'", 'https://*.supabase.co', 'wss://*.supabase.co']);
  expect(policy['object-src']).toEqual(["'none'"]);
  expect(policy['base-uri']).toEqual(["'self'"]);
  expect(policy['frame-ancestors']).toEqual(["'self'"]);
});

test('every page of the app gets the full set, and the pages with their own policy get none of it', () => {
  const documents = ['/', '/w/acme/inbox', '/connect/devmode', '/connect/mcp', '/signin', '/index.html', '/canvas/index.html', '/agent/join.html'];
  const files = ['/assets/index-abc123.js', '/devmode.js', '/devmode-overlay.js', '/devmode-frame.js', '/theme-init.js', '/agent/join.js', '/.well-known/devmode-jwks.json', '/api/handler', '/api/storage/abc'];
  for (const pathname of [...documents, ...files]) {
    const headers = securityHeadersFor(pathname);
    expect(Object.keys(headers), pathname).toEqual(expect.arrayContaining(['content-security-policy', 'x-frame-options', 'referrer-policy', 'x-content-type-options', 'permissions-policy', 'strict-transport-security']));
    expect(headers['referrer-policy'], pathname).toBe('strict-origin-when-cross-origin');
    expect(headers['strict-transport-security'], pathname).toBe('max-age=31536000; includeSubDomains');
    expect(headers['strict-transport-security'], pathname).not.toContain('preload');
  }
  // These functions send headers of their own, and two Content-Security-Policy headers would both be enforced.
  for (const pathname of ['/api/devmode/frame', '/api/forms/abc123', '/api/auth/sso/authorize', '/api/auth/sso/token']) expect(securityHeadersFor(pathname), pathname).toEqual({});
  // The rest of /api/auth keeps the site's headers.
  expect(securityHeadersFor('/api/auth/token')['referrer-policy']).toBe('strict-origin-when-cross-origin');
  // Pages that need it are told by name which origin may read them; scripts other sites load are not.
  for (const pathname of documents) expect(securityHeadersFor(pathname)['access-control-allow-origin'], pathname).toBe(APP_ORIGIN);
  for (const pathname of files) expect(securityHeadersFor(pathname)['access-control-allow-origin'], pathname).toBeUndefined();
  for (const rule of vercelHeaderRules()) {
    for (const h of rule.headers) expect(h.value, rule.source).not.toBe('*');
  }
});

test('a rule source is a plain regular expression that matches whole paths only', () => {
  const rule = vercelHeaderRules()[0];
  expect(ruleApplies(rule, '/api/devmode/frame')).toBe(false);
  expect(ruleApplies(rule, '/api/devmode/call')).toBe(true);
  expect(ruleApplies(rule, '/api/forms/x')).toBe(false);
  expect(ruleApplies(rule, '/api/formsx')).toBe(true);
  expect(ruleApplies(rule, '/api/auth/sso/resume')).toBe(false);
  expect(ruleApplies(rule, '/api/auth/ssox')).toBe(true);
});

test('the widget sandbox gets its own headers only, the ones the hub renderer names, and no alias gets them', () => {
  expect(WIDGET_SANDBOX_PATH).toBe(bridge.WIDGET_SANDBOX_PATH);
  expect(WIDGET_CSP).toBe(bridge.WIDGET_CSP);
  expect(WIDGET_SANDBOX_HEADERS).toEqual(bridge.WIDGET_SANDBOX_RESPONSE_HEADERS);
  const lower = Object.fromEntries(Object.entries(WIDGET_SANDBOX_HEADERS).map(([k, v]) => [k.toLowerCase(), v]));
  expect(securityHeadersFor(WIDGET_SANDBOX_PATH)).toEqual({
    ...lower,
    'permissions-policy': BASELINE_HEADERS['permissions-policy'],
    'strict-transport-security': BASELINE_HEADERS['strict-transport-security'],
  });
  expect(securityHeadersFor(WIDGET_SANDBOX_PATH)['content-security-policy']).not.toContain("script-src 'self'");
  // Anything else by that name is the app shell, under the site's own policy.
  for (const alias of ['/widget-sandbox.html/', '/WIDGET-SANDBOX.HTML', '//widget-sandbox.html', '/x/widget-sandbox.html']) {
    expect(securityHeadersFor(alias)['content-security-policy'], alias).toBe(contentSecurityPolicy());
  }
});

test('the function-set pages carry the baseline the site-wide rule would have given them', () => {
  const site = securityHeadersFor('/');
  expect(BASELINE_HEADERS['x-content-type-options']).toBe(site['x-content-type-options']);
  expect(BASELINE_HEADERS['permissions-policy']).toBe(site['permissions-policy']);
  expect(BASELINE_HEADERS['strict-transport-security']).toBe(site['strict-transport-security']);
});

test('no page needs an inline script, so none is allowed', () => {
  for (const file of ['index.html', 'public/agent/join.html', 'public/canvas/index.html']) {
    const html = read(file);
    const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
    expect(scripts.length, file).toBeGreaterThan(0);
    for (const attrs of scripts) expect(attrs, `${file}: <script${attrs}>`).toMatch(/\ssrc=/);
    expect(html, `${file} has an inline event handler`).not.toMatch(/<[a-z][^>]*\son[a-z]+\s*=/i);
    expect(html, `${file} has a javascript: address`).not.toMatch(/javascript:/i);
  }
  // The files that replaced them are there to be served.
  expect(read('index.html')).toContain('<script src="/theme-init.js"></script>');
  expect(fs.existsSync(path.join(hub, 'public/theme-init.js'))).toBe(true);
  expect(read('public/agent/join.html')).toContain('<script src="join.js"></script>');
  expect(fs.existsSync(path.join(hub, 'public/agent/join.js'))).toBe(true);
});

/** The verify skill's dev server, driven without a socket: what it sends for a path. */
async function devServerHeaders(pathname: string, host = '127.0.0.1:5400') {
  const preamble = '\n  import RefreshRuntime from "/@react-refresh"\n  RefreshRuntime.injectIntoGlobalHook(window)\n';
  let middleware!: (req: unknown, res: unknown, next: (e?: unknown) => void) => void;
  const server = {
    middlewares: { use: (fn: typeof middleware) => (middleware = fn) },
    transformIndexHtml: async () =>
      `<html><head><script type="module" src="/@vite/client"></script><script type="module">${preamble}</script></head><body></body></html>`,
  } as unknown as ViteDevServer;
  const plugin = securityHeaders();
  (plugin.configureServer as (s: ViteDevServer) => void)(server);
  const sent: Record<string, string> = {};
  await new Promise<void>((resolve, reject) => {
    middleware({ url: `${pathname}?x=1`, headers: { host } }, { setHeader: (k: string, v: string) => (sent[k] = v) }, (e) => (e ? reject(e as Error) : resolve()));
  });
  return { sent, preamble };
}

test('the verify skill sends production headers, plus only what a dev server cannot do without', async () => {
  const { sent, preamble } = await devServerHeaders('/w/acme/inbox');
  const hash = `'sha256-${createHash('sha256').update(preamble).digest('base64')}'`;
  const production = securityHeadersFor('/w/acme/inbox');
  const { 'content-security-policy': dev, ...rest } = sent;
  const { 'content-security-policy': live, ...restLive } = production;
  expect(rest).toEqual(restLive);
  // The one inline script is React's refresh preamble, allowed by its hash; the hot-reload socket is this server.
  expect(dev).toBe(contentSecurityPolicy({ scriptHashes: [hash.slice(1, -1)], connect: ['ws://127.0.0.1:5400'] }));
  expect(directives(dev)['script-src']).toEqual(["'self'", hash]);
  expect(directives(dev)['script-src']).not.toContain("'unsafe-inline'");
  // With those two things taken out it is production's policy.
  expect(dev.replace(` ${hash}`, '').replace(' ws://127.0.0.1:5400', '')).toBe(live);

  // And it leaves alone what production leaves alone.
  expect((await devServerHeaders('/api/devmode/frame')).sent).toEqual({});
});

/** The dev server's dev mode scripts, driven without a socket: what it sends for a path. */
async function devmodeScriptResponse(pathname: string) {
  let middleware!: (req: unknown, res: unknown, next: () => void) => void;
  const plugin = devmodeScripts();
  (plugin.configResolved as (c: { root: string }) => void)({ root: hub });
  (plugin.configureServer as (s: ViteDevServer) => void)({ middlewares: { use: (fn: typeof middleware) => (middleware = fn) } } as unknown as ViteDevServer);
  const sent: Record<string, string> = {};
  const res = { statusCode: 200, setHeader: (k: string, v: string) => (sent[k] = v), end: undefined as unknown as (body?: unknown) => void };
  return new Promise<{ status: number; headers: Record<string, string>; body?: Buffer | string; passedOn: boolean }>((resolve) => {
    res.end = (body) => resolve({ status: res.statusCode, headers: sent, body: body as Buffer | string, passedOn: false });
    middleware({ url: `${pathname}?x=1` }, res, () => resolve({ status: 0, headers: sent, passedOn: true }));
  });
}

test('a released dev mode overlay is cached for a year, immutable, in vercel.json and on the dev server alike', async () => {
  const version = latestVersion(readManifest(hub))!;
  const rule = vercel.headers.find((r) => r.source === '/devmode/v/(.*)');
  expect(rule?.headers).toEqual([{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }]);
  expect(PINNED_CACHE_CONTROL).toBe(rule!.headers[0].value);

  const served = await devmodeScriptResponse(`/devmode/v/${version}/overlay.js`);
  expect(served.headers['cache-control']).toBe(PINNED_CACHE_CONTROL);
  expect(served.headers['content-type']).toMatch(/^text\/javascript/);
  // The page adds it with crossorigin="anonymous", which needs the header Vercel sends for every static file.
  expect(served.headers['access-control-allow-origin']).toBe('*');
  // Exactly the committed bytes: a hash check in the browser depends on it.
  expect((served.body as Buffer).equals(fs.readFileSync(layout(hub).file(version)))).toBe(true);

  // Only versions that were released; the path can't reach anything else.
  for (const bad of ['/devmode/v/9.9.9/overlay.js', '/devmode/v/..%2f..%2fpackage.json/overlay.js', '/devmode/v/../../package.json/overlay.js', '/devmode/v/0.2.0%2f..%2f..%2fx/overlay.js']) {
    const r = await devmodeScriptResponse(bad);
    expect(r.status === 404 || r.passedOn, bad).toBe(true);
    expect(r.headers['cache-control'], bad).toBeUndefined();
  }
  // The scripts that are rebuilt on every deploy are never cached like that.
  expect(PINNED_CACHE_CONTROL).not.toBe('no-store');
  const loader = await devmodeScriptResponse('/devmode.js');
  expect(loader.headers['cache-control']).toBe('no-store');
});
