import { afterEach, expect, test, vi } from 'vitest';
import { isDirectSyncAddress, syncArtifact, syncControl, SYNC_ERRORS, type SyncReply } from '../src/sync/controls';
import { fakeSync, fakeSyncFetch, HTTP_ERRORS, TEST_TOKEN } from './helpers/sync-control';

afterEach(() => vi.unstubAllGlobals());

const token = async () => TEST_TOKEN;
test('sends a same-origin authenticated, non-cacheable POST and follows no redirects', async () => {
  const fake = fakeSync();
  const fetch = vi.fn(fakeSyncFetch(fake));
  vi.stubGlobal('fetch', fetch);
  const { status } = await syncControl(token, { action: 'status' });
  expect(status).toEqual(fake.status);
  expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/sync', {
    method: 'POST', cache: 'no-store', credentials: 'omit', mode: 'same-origin', redirect: 'error',
    headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'Content-Type': 'application/json' },
    body: '{"action":"status"}', signal: expect.any(AbortSignal),
  });
});

test.each(Object.keys(HTTP_ERRORS) as Array<keyof typeof HTTP_ERRORS>)('maps %s to its own message', async (code) => {
  const fake = fakeSync();
  fake.failNext(code);
  vi.stubGlobal('fetch', fakeSyncFetch(fake));
  await expect(syncControl(token, { action: 'status' })).rejects.toThrow(SYNC_ERRORS[code]);
  expect(new Set(Object.values(SYNC_ERRORS)).size).toBe(Object.keys(HTTP_ERRORS).length);
});

test('never makes a request without a launch token', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(syncControl(async () => null, { action: 'status' })).rejects.toThrow(SYNC_ERRORS.unauthorized);
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  Response.json({ error: 'unrecognised response text' }, { status: 503 }),
  Response.json({ status: { state: 'unrecognised' } }),
  new Response('malformed response'),
])('handles unexpected responses without displaying the body', async (response) => {
  vi.stubGlobal('fetch', async () => response);
  await expect(syncControl(token, { action: 'status' })).rejects.toThrow(SYNC_ERRORS.unavailable);
});

test('requires a non-empty text artifact', () => {
  const reply: SyncReply = { status: fakeSync().status, invitation: 'opaque', recoveryWords: [] };
  expect(syncArtifact(reply, 'invitation')).toBe('opaque');
  expect(() => syncArtifact(reply, 'recoveryWords')).toThrow(SYNC_ERRORS.unavailable);
  expect(() => syncArtifact(reply, 'request')).toThrow(SYNC_ERRORS.unavailable);
});

const endpointId = 'a'.repeat(64);

test('recognises the core’s direct IPv4 and IPv6 loopback address', () => {
  expect(isDirectSyncAddress({
    id: endpointId, addrs: [{ Ip: '127.0.0.1:1234' }, { Ip: '[::1]:1235' }],
  })).toBe(true);
});

test.each([
  null,
  { id: endpointId, addrs: [] },
  { id: 'invalid', addrs: [{ Ip: '127.0.0.1:1234' }] },
  { id: endpointId, addrs: [{ Ip: '192.168.0.1:1234' }] },
  { id: endpointId, addrs: [{ Ip: '127.0.0.999:1234' }] },
  { id: endpointId, addrs: [{ Ip: '[::1]:65536' }] },
  { id: endpointId, addrs: [{ Ip: '127.0.0.1:1234' }, { Relay: 'https://relay.example.invalid/' }] },
])('does not expose a direct exchange for %j', (address) => {
  expect(isDirectSyncAddress(address)).toBe(false);
});
