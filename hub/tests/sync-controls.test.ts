import { afterEach, expect, test, vi } from 'vitest';
import { isDirectSyncAddress, syncArtifact, syncControl, SYNC_ERRORS, type SyncReply } from '../src/sync/controls';
import { ARTIFACTS, fakeSync, fakeSyncFetch, HTTP_ERRORS, IMPORT_ATTACHMENT_REFUSAL, TEST_TOKEN, WORKSPACE } from './helpers/sync-control';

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

test.each([
  [{ action: 'create', workspaceId: WORKSPACE, deviceName: 'My Mac' }, '  '],
  [{ action: 'status' }, 'Unexpected detail outside enrollment.'],
] as const)('uses the enrollment fallback when the create message is unavailable for %j', async (request, message) => {
  const fake = fakeSync();
  fake.failNext('sync_source_changed', request.action, { message });
  vi.stubGlobal('fetch', fakeSyncFetch(fake));
  await expect(syncControl(token, request)).rejects.toMatchObject({
    code: 'sync_source_changed',
    message: SYNC_ERRORS.sync_source_changed,
  });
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

test('accepts attachment progress while bytes are staged and when only verification remains', async () => {
  const fake = fakeSync({
    state: 'catching_up',
    attachments: { pendingFiles: 2, pendingBytes: 0, blockedReason: null },
  });
  vi.stubGlobal('fetch', fakeSyncFetch(fake));
  await expect(syncControl(token, { action: 'status' })).resolves.toMatchObject({
    status: { state: 'catching_up', attachments: { pendingFiles: 2, pendingBytes: 0, blockedReason: null } },
  });
  const { attachments, ...olderStatus } = fake.status;
  expect(attachments?.pendingFiles).toBe(2);
  vi.stubGlobal('fetch', async () => Response.json({ status: olderStatus }));
  await expect(syncControl(token, { action: 'status' })).resolves.toEqual({ status: olderStatus });
});

test.each([
  { pendingFiles: -1, pendingBytes: 0, blockedReason: null },
  { pendingFiles: 1, pendingBytes: 0.5, blockedReason: null },
  { pendingFiles: 1, pendingBytes: 0, blockedReason: 'unknown' },
])('refuses malformed attachment progress %j', async (attachments) => {
  vi.stubGlobal('fetch', async () => Response.json({ status: { ...fakeSync().status, attachments } }));
  await expect(syncControl(token, { action: 'status' })).rejects.toThrow(SYNC_ERRORS.unavailable);
});

test('saves and clears the preferred relay via the authenticated local control', async () => {
  const fake = fakeSync();
  const fetch = vi.fn(fakeSyncFetch(fake));
  vi.stubGlobal('fetch', fetch);
  await expect(syncControl(token, { action: 'set_relay', relayUrl: 'https://relay.example.com' })).resolves.toMatchObject({
    status: { relayUrl: 'https://relay.example.com', relayRestartRequired: true, syncPath: null },
  });
  await expect(syncControl(token, { action: 'set_relay', relayUrl: null })).resolves.toMatchObject({
    status: { relayUrl: null, relayRestartRequired: false, syncPath: null },
  });
  expect(fetch.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
    ['/api/sync', { action: 'set_relay', relayUrl: 'https://relay.example.com' }],
    ['/api/sync', { action: 'set_relay', relayUrl: null }],
  ]);
});

test.each([
  { relayUrl: 12 },
  { relayRestartRequired: 'true' },
  { syncPath: { kind: 'relay' } },
  { syncPath: { kind: 'relay', host: ' ' } },
  { syncPath: { kind: 'unknown' } },
])('refuses malformed relay status %j', async (relay) => {
  vi.stubGlobal('fetch', async () => Response.json({ status: { ...fakeSync().status, ...relay } }));
  await expect(syncControl(token, { action: 'status' })).rejects.toThrow(SYNC_ERRORS.unavailable);
});

test('requires a non-empty text artifact', () => {
  const reply: SyncReply = { status: fakeSync().status, invitation: 'opaque', recoveryWords: [] };
  expect(syncArtifact(reply, 'invitation')).toBe('opaque');
  expect(() => syncArtifact(reply, 'recoveryWords')).toThrow(SYNC_ERRORS.unavailable);
  expect(() => syncArtifact(reply, 'request')).toThrow(SYNC_ERRORS.unavailable);
});

test('verifies the selected original archive locally before opt-in', async () => {
  const fake = fakeSync();
  const fetch = vi.fn(fakeSyncFetch(fake));
  vi.stubGlobal('fetch', fetch);
  const request = { action: 'repair_import', workspaceId: WORKSPACE, archivePath: ARTIFACTS.originalExportPath } as const;
  const { repair, status } = await syncControl(token, request);
  expect(fake.calls).toEqual([request]);
  expect(repair).toMatchObject({ state: 'verified', workspaceId: WORKSPACE });
  expect(status).toMatchObject({ state: 'off', optedIn: false });
  expect(fetch.mock.calls[0][1]).toMatchObject({ mode: 'same-origin', signal: undefined });
});

test.each([
  ['up_to_date', false, 'workspace_already_enrolled', 'This profile is already enrolled for another workspace. Use a separate profile to sync this workspace.'],
  ['off', true, 'workspace_already_enrolled', 'This profile is already enrolled for another workspace. Use a separate profile to sync this workspace.'],
  ['removed', false, 'profile_left', 'This profile has permanently left device sync. Use a separate profile to turn on sync.'],
] as const)('reports the exact create refusal for %s (paused %s)', async (state, paused, code, message) => {
  const fake = fakeSync({ state, paused, optedIn: true, workspaceId: 'other-workspace' });
  vi.stubGlobal('fetch', fakeSyncFetch(fake));
  await expect(syncControl(token, {
    action: 'create', workspaceId: WORKSPACE, deviceName: 'Second Mac',
  })).rejects.toMatchObject({ code, message });
  expect(fake.status).toMatchObject({ state, paused, workspaceId: 'other-workspace' });
});

test('shows an ordinary unverified row without using arbitrary response text', async () => {
  vi.stubGlobal('fetch', async () => Response.json({
    error: 'import_row_unverified', message: 'untrusted response text', row: { table: 'issues', id: 'legacy-issue' },
  }, { status: 409 }));
  await expect(syncControl(token, {
    action: 'repair_import', workspaceId: WORKSPACE, archivePath: ARTIFACTS.originalExportPath,
  })).rejects.toThrow(`${SYNC_ERRORS.import_row_unverified} Row issues (legacy-issue).`);
});

test('shows the core’s exact attachment verification message and row', async () => {
  const fake = fakeSync();
  fake.failNext('import_row_unverified', 'repair_import', IMPORT_ATTACHMENT_REFUSAL);
  vi.stubGlobal('fetch', fakeSyncFetch(fake));
  await expect(syncControl(token, {
    action: 'repair_import', workspaceId: WORKSPACE, archivePath: ARTIFACTS.originalExportPath,
  })).rejects.toMatchObject({
    code: 'import_row_unverified',
    message: `${IMPORT_ATTACHMENT_REFUSAL.message} Row _storage (legacy-attachment).`,
  });
});

test.each([
  ['import_provenance_required', "Choose this workspace's original export file to verify its import before turning on sync."],
  ['import_archive_unavailable', 'Select the original workspace export file. If it is unavailable, this profile can still be used locally.'],
  ['import_archive_wrong_workspace', 'This export is for another workspace. Select the original export for this workspace.'],
  ['import_archive_mismatch', "The file does not match this profile's import history. Choose the unmodified original export, or keep using this profile locally."],
  ['import_archive_invalid', 'This export could not be verified. Choose the original KRNL workspace export.'],
  ['import_row_unverified', 'This row cannot be matched to the original export. Keep this profile and try the unmodified original export or a backup with the original row history.'],
  ['import_repair_owner_required', 'Only the workspace owner can verify this export.'],
] as const)('preserves the core wording for %s', (code, expected) => {
  expect(SYNC_ERRORS[code]).toBe(expected);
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
