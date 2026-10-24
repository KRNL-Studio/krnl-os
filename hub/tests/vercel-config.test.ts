// vercel.json: a missing file under /assets must reach the server (which answers 404, uncached),
// and not fall into the catch-all that serves the app shell with the year-long cache set for /assets.
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

type Rewrite = { source: string; destination: string };
const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')) as {
  rewrites: Rewrite[];
  headers: { source: string; headers: { key: string; value: string }[] }[];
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

test('existing hashed files are still cached for a year', () => {
  const rule = config.headers.find((h) => h.source === '/assets/(.*)');
  expect(rule?.headers).toContainEqual({ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' });
});
