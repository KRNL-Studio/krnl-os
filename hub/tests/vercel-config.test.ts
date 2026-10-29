// vercel.json: a missing file under /assets or /devmode/v must reach the server (which answers 404,
// uncached), and not fall into the catch-all that serves the app shell with the year-long cache set there.
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

type Rewrite = { source: string; destination: string };
const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')) as {
  rewrites: Rewrite[];
  headers: {
    source: string;
    has?: { type: string; key: string }[];
    missing?: { type: string; key: string }[];
    headers: { key: string; value: string }[];
  }[];
};

test('a missing /assets file is sent to the server before the app shell catch-all', () => {
  const at = config.rewrites.findIndex((r) => r.source === '/assets/:path*');
  const shell = config.rewrites.findIndex((r) => r.destination === '/index.html');
  expect(at).toBeGreaterThanOrEqual(0);
  expect(shell).toBeGreaterThan(at);
  expect(config.rewrites[at].destination).toBe('/api/handler?__path=missing-asset');
  // The catch-all really does match /assets paths, which is why the rule above has to come first.
  expect(new RegExp(`^${config.rewrites[shell].source}$`).test('/assets/index-abc123.js')).toBe(true);
});

test('an overlay version that was never released is sent to the server too, not the app shell cached for a year', () => {
  const at = config.rewrites.findIndex((r) => r.source === '/devmode/v/:path*');
  const shell = config.rewrites.findIndex((r) => r.destination === '/index.html');
  expect(at).toBeGreaterThanOrEqual(0);
  expect(shell).toBeGreaterThan(at);
  expect(config.rewrites[at].destination).toBe('/api/handler?__path=missing-asset');
  expect(new RegExp(`^${config.rewrites[shell].source}$`).test('/devmode/v/9.9.9/overlay.js')).toBe(true);
});

test('existing hashed files are still cached for a year', () => {
  const rule = config.headers.find((h) => h.source === '/assets/(.*)');
  expect(rule?.headers).toContainEqual({ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' });
});

test('a released dev mode overlay is cached for a year, and nothing else under /devmode is', () => {
  const rule = config.headers.find((h) => h.source === '/devmode/v/(.*)');
  expect(rule?.headers).toEqual([{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }]);
  // The rule covers the versioned files and not the scripts that are rebuilt on every deploy.
  const covers = (pathname: string) => new RegExp(`^${rule!.source}$`).test(pathname);
  expect(covers('/devmode/v/0.2.0/overlay.js')).toBe(true);
  for (const unversioned of ['/devmode.js', '/devmode-overlay.js', '/devmode-frame.js']) {
    expect(covers(unversioned), unversioned).toBe(false);
    expect(
      config.headers.find(
        (h) => new RegExp(`^${h.source}$`).test(unversioned) && h.headers.some((x) => /immutable/.test(x.value)),
      ),
    ).toBeUndefined();
  }
});

test('a canvas file named by its contents is cached for good, and the canvas page and anything unnamed are checked every time (KOB-151)', () => {
  const canvas = config.headers.filter((h) => new RegExp(`^${h.source}$`).test('/canvas/app.js'));
  const named = canvas.filter((h) => h.has?.some((x) => x.type === 'query' && x.key === 'v'));
  const unnamed = canvas.filter((h) => h.missing?.some((x) => x.type === 'query' && x.key === 'v'));
  expect(named.map((h) => h.headers)).toEqual([
    [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }],
  ]);
  expect(unnamed.map((h) => h.headers)).toEqual([[{ key: 'Cache-Control', value: 'no-cache' }]]);
  // No other rule sets a cache on canvas files: a stale copy is what let a page run another deploy's scripts.
  expect(
    canvas.filter(
      (h) => !named.includes(h) && !unnamed.includes(h) && h.headers.some((x) => x.key === 'Cache-Control'),
    ),
  ).toEqual([]);
});

test('the function answers HEAD, so a missing file is a 404 to curl -I as well (KOB-39)', () => {
  const entry = readFileSync(new URL('../api/handler.js', import.meta.url), 'utf8');
  expect(entry).toMatch(/^export const HEAD = run;$/m);
});
