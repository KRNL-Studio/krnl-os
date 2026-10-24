import { afterEach, expect, test, vi } from 'vitest';
import { setup } from '../tests/setup';

afterEach(() => vi.restoreAllMocks());

const token = 'a'.repeat(64);

test('a form page and the dev mode frame answer sixty opens a minute to one address, then say when to come back', async () => {
  const t = setup();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  const here = t.withClient('203.0.113.7');
  for (const path of [`/api/forms/${token}`, '/api/devmode/frame?site=nope']) {
    for (let i = 0; i < 60; i++) expect((await here.fetch(path)).status, `${path} ${i}`).toBe(404);
    const refused = await here.fetch(path);
    expect(refused.status, path).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await refused.text()).toContain('Too many requests');
    // Another address is not held up by it.
    expect((await t.withClient('203.0.113.8').fetch(path)).status).toBe(404);
  }
});

test('the refused page carries the same protective headers as the page it stands in for', async () => {
  const t = setup();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  const here = t.withClient('203.0.113.9');
  for (let i = 0; i < 60; i++) {
    await here.fetch(`/api/forms/${token}`);
    await here.fetch('/api/devmode/frame?site=nope');
  }
  for (const path of [`/api/forms/${token}`, '/api/devmode/frame?site=nope']) {
    const refused = await here.fetch(path);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(refused.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(refused.headers.get('x-content-type-options')).toBe('nosniff');
    expect(refused.headers.get('cache-control')).toBe('no-store');
  }
});

test('the two pages are counted apart, and sending a form is counted apart from opening one', async () => {
  const t = setup();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  const here = t.withClient('203.0.113.10');
  for (let i = 0; i < 61; i++) await here.fetch(`/api/forms/${token}`);
  expect((await here.fetch(`/api/forms/${token}`)).status).toBe(429);
  expect((await here.fetch('/api/devmode/frame?site=nope')).status).toBe(404);
  const post = await here.fetch(`/api/forms/${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  expect(post.status).toBe(404);
});
