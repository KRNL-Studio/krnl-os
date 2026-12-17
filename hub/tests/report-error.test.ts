// The browser side of error reports (src/lib/reportError.ts): what is sent, and what is not.
import { ConvexError } from 'convex/values';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { reportClientError, resetErrorReports, setErrorReportAuth } from '../src/lib/reportError';

const calls: { url: string; init: RequestInit }[] = [];
beforeEach(() => {
  resetErrorReports();
  setErrorReportAuth(null);
  calls.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(null, { status: 204 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const body = (i = 0) => JSON.parse(calls[i].init.body as string);

test('sends the error’s message and the page, and the workspace when the page is in one', async () => {
  await reportClientError(new TypeError('x is undefined'), '/w/k57abc/docs/k57def');
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe('/api/client-error');
  expect(calls[0].init.method).toBe('POST');
  expect(body()).toEqual({
    message: 'TypeError: x is undefined',
    route: '/w/k57abc/docs/k57def',
    workspaceId: 'k57abc',
  });
});

test('sends no workspace outside one, and cuts a long message', async () => {
  await reportClientError(new Error('y'.repeat(900)), '/connections');
  expect(body()).toEqual({ message: `Error: ${'y'.repeat(493)}`, route: '/connections' });
});

test('says who is reporting when someone is signed in', async () => {
  setErrorReportAuth(async () => 'token-123');
  await reportClientError(new Error('boom'), '/');
  expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer token-123');
  // A token that cannot be fetched is an anonymous report, not a lost one.
  resetErrorReports();
  setErrorReportAuth(async () => {
    throw new Error('no token');
  });
  await reportClientError(new Error('boom'), '/');
  expect(calls).toHaveLength(2);
  expect((calls[1].init.headers as Record<string, string>).authorization).toBeUndefined();
});

test('sends nothing for a stale tab after a deploy, or an error a function raised on purpose', async () => {
  await reportClientError(new TypeError('Failed to fetch dynamically imported module: /assets/Docs-abc.js'), '/');
  await reportClientError(new ConvexError('You are not in this workspace'), '/');
  expect(calls).toEqual([]);
});

test('sends each error once, and only a few in a page’s life', async () => {
  await reportClientError(new Error('same'), '/a');
  await reportClientError(new Error('same'), '/a');
  expect(calls).toHaveLength(1);
  for (let i = 0; i < 10; i++) await reportClientError(new Error(`different ${i}`), '/a');
  expect(calls).toHaveLength(5);
});

test('never throws, even when the report cannot be sent', async () => {
  vi.stubGlobal('fetch', async () => {
    throw new Error('offline');
  });
  await expect(reportClientError(new Error('boom'), '/')).resolves.toBeUndefined();
});

test('a background import reports each cause once across routes in a tab', async () => {
  const missing = 'Failed to fetch dynamically imported module: /assets/KnowledgeWebMcp-old.js';
  for (const path of ['/w/one/chat', '/w/one/docs']) {
    await reportClientError(new TypeError(missing), path, 'background');
    await reportClientError(new SyntaxError('Invalid module'), path, 'background');
  }
  expect(calls).toHaveLength(2);
  expect(body()).toMatchObject({ message: `TypeError: ${missing}`, route: '/w/one/chat' });
  expect(body(1).message).toBe('SyntaxError: Invalid module');
});

test('reloading the same tab keeps the background report history without storing error text', async () => {
  const stored = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  const report = () => reportClientError(new Error('Missing tools export'), '/w/one/chat', 'background');
  await report();
  resetErrorReports();
  await report();
  expect(calls).toHaveLength(1);
  expect(JSON.stringify([...stored])).not.toContain('Missing tools export');
  stored.clear();
  resetErrorReports();
  await report();
  expect(calls).toHaveLength(2);
});
