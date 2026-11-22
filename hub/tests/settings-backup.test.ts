// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { SettingsBackup } from '../src/backup/SettingsBackup';
import { RestorePage } from '../src/backup/RestorePage';
import { BACKUP_ERRORS, type BackupRequest, type BackupStatus } from '../src/backup/controls';
import { fakeSync } from './helpers/sync-control';

const auth = vi.hoisted(() => ({ deviceSync: true, getAccessToken: async () => 'local-test-token' }));
vi.mock('../src/auth/index', () => ({ useAuth: () => auth }));

const workspace = { id: 'workspace-test', owner: true };
const off: BackupStatus = {
  state: 'off', configured: true, canEnable: true, canRestore: false, kitPending: false, restartRequired: false,
  workspaceId: workspace.id, checkpointAt: null,
};

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  auth.deviceSync = true;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function mockControl(answer: (request: BackupRequest) => Response) {
  const fetch = vi.fn((url: string, init: RequestInit) => {
    expect(url).toBe('/api/backup');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer local-test-token');
    expect(init.cache).toBe('no-store');
    expect(init.credentials).toBe('omit');
    return Promise.resolve(answer(JSON.parse(String(init.body)) as BackupRequest));
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const show = (value: typeof workspace | null = workspace) => act(() => root.render(createElement(
  MemoryRouter, null, createElement(SettingsBackup, { workspace: value ?? undefined }),
)));

async function press(name: string) {
  await act(() => {
    const button = [...host.querySelectorAll('button')].find((element) => element.textContent?.trim() === name);
    if (!button) throw new Error(`Missing button: ${name}`);
    button.click();
  });
}

async function type(label: string, text: string) {
  await act(() => {
    const named = [...host.querySelectorAll('label')].find((element) => element.textContent === label);
    const input = named && document.getElementById(named.htmlFor);
    if (!(input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement)) throw new Error(`Missing field: ${label}`);
    const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
    set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const submit = () => act(() => {
  const form = host.querySelector('form');
  if (!form) throw new Error('Missing backup dialog form');
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
});

test('hosted Settings makes no request for local backup controls', async () => {
  auth.deviceSync = false;
  const fetch = mockControl(() => Response.json({ status: off }));
  await show();
  expect(host.textContent).toBe('');
  expect(fetch).not.toHaveBeenCalled();
});

test('enable keeps the kit in the dialog until the owner acknowledges it', async () => {
  const requests: BackupRequest[] = [];
  const ready = { ...off, state: 'ready', canEnable: false, kitPending: true };
  mockControl((request) => {
    requests.push(request);
    if (request.action === 'enable') return Response.json({ status: ready, kit: 'synthetic kit' });
    if (request.action === 'acknowledge_kit') return Response.json({ status: { ...ready, kitPending: false } });
    return Response.json({ status: off });
  });
  await show();
  await press('Turn on backup');
  await type('Recovery words', 'synthetic words');
  await submit();
  expect((host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('synthetic kit');
  await press('I saved the kit');
  expect(host.querySelector('textarea')).toBeNull();
  expect(host.textContent).toContain('Back up now');
  expect(requests).toEqual([
    { action: 'status' }, { action: 'enable', recoveryWords: 'synthetic words' }, { action: 'acknowledge_kit' },
  ]);
});

test('restore keeps a rejected kit available for correction and explains the failure', async () => {
  const empty = { ...off, canEnable: false, canRestore: true, workspaceId: null };
  mockControl((request) => request.action === 'preview_restore'
    ? Response.json({ error: 'recovery_reserved' }, { status: 409 })
    : Response.json({ status: empty }));
  await show(null);
  await press('Restore from a kit');
  await type('Device name', 'Fresh Mac');
  await type('Recovery kit', 'synthetic kit');
  await submit();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(BACKUP_ERRORS.recovery_reserved);
  expect((host.querySelector('textarea') as HTMLTextAreaElement).value).toBe('synthetic kit');
});

test('turning off explains the local workspace and hosted backup result', async () => {
  mockControl(() => Response.json({ status: { ...off, state: 'ready', canEnable: false, checkpointAt: 42 } }));
  await show();
  await press('Turn off backup');
  expect(host.textContent).toContain('Local workspace data stays here.');
  expect(host.textContent).toContain('The service deletes its backup copies');
});


test.each([true, false])('reviews a signed checkpoint before allowing a total-loss declaration (%s)', async (canDeclareLoss) => {
  const empty = { ...off, canEnable: false, canRestore: true, workspaceId: null };
  const point = { generation: 4, digest: 'a'.repeat(64) };
  const requests: BackupRequest[] = [];
  const preview = { checkpoint: point, checkpointAt: 1_750_000_000_000, canDeclareLoss };
  mockControl((request) => {
    requests.push(request);
    if (request.action === 'preview_restore') return Response.json({ status: empty, recoveryPreview: preview });
    if (request.action === 'declare_total_loss') {
      return Response.json({ status: { ...empty, state: 'restored', workspaceId: workspace.id } });
    }
    return Response.json({ status: empty });
  });
  await show(null);
  await press('Restore from a kit');
  expect(host.textContent).toContain('pair from that device');
  await type('Device name', 'Fresh Mac');
  await type('Recovery kit', 'synthetic kit');
  await submit();
  expect(host.querySelector('time')?.dateTime).toBe(new Date(preview.checkpointAt).toISOString());
  await submit();
  expect(requests.map((request) => request.action)).toEqual(['status', 'preview_restore']);
  const choice = host.querySelector<HTMLElement>('[role="checkbox"]');
  if (canDeclareLoss) {
    expect(host.textContent).toContain('will be gone');
    await act(() => choice?.click());
    await submit();
    expect(requests.at(-1)).toEqual({
      action: 'declare_total_loss', kit: 'synthetic kit', deviceName: 'Fresh Mac', checkpoint: point,
    });
  } else {
    expect(choice).toBeNull();
    expect(host.textContent).toContain('cannot open for writing');
  }
});

test('restored owner can record what to do with a checkpoint work item', async () => {
  const status = { ...off, state: 'restored', canEnable: false, canReviewWork: true };
  const requests: BackupRequest[] = [];
  mockControl((request) => {
    requests.push(request);
    if (request.action === 'recovery_work' || request.action === 'record_recovery_work') {
      return Response.json({ status, recoveryWork: {
        epoch: 2, items: [{ index: 0, kind: 'Runner work', decision: request.action === 'record_recovery_work' ? request.decision : null }],
      } });
    }
    return Response.json({ status });
  });
  await show();
  await press('Review work from lost devices');
  expect(host.textContent).toContain('may have run on the lost device');
  expect(host.textContent).toContain('Automatic execution is still paused');
  await press('Do not retry');
  expect(host.textContent).toContain('Marked to skip any retry.');
  expect(requests.at(-1)).toEqual({ action: 'record_recovery_work', epoch: 2, index: 0, decision: 'do_not_retry' });
});

test('owner collects signed backup approvals from each other device before turning it on', async () => {
  const requests: BackupRequest[] = [];
  mockControl((request) => {
    requests.push(request);
    if (request.action === 'enable' && !request.approvals) {
      return Response.json({ status: off, approvalDraft: { request: 'signed request', waitingDevices: ['Second Mac'] } });
    }
    if (request.action === 'enable') {
      return Response.json({ status: { ...off, state: 'ready', canEnable: false, kitPending: true }, kit: 'synthetic kit' });
    }
    return Response.json({ status: off });
  });
  await show();
  await press('Turn on backup');
  await type('Recovery words', 'synthetic words');
  await submit();
  expect(host.textContent).toContain('Second Mac');
  expect(host.textContent).toContain('use Remove this device in Backup');
  expect(host.textContent).not.toContain('synthetic words');
  await type('Signed approvals, one per line', 'signed reply');
  await submit();
  expect(requests.at(-1)).toEqual({ action: 'enable', recoveryWords: 'synthetic words', approvals: 'signed reply' });
  expect(host.textContent).toContain('I saved the kit');
});

test('another owner device signs only after an explicit approval', async () => {
  const status = { ...off, canEnable: false, canApproveBackup: true };
  const requests: BackupRequest[] = [];
  mockControl((request) => {
    requests.push(request);
    return Response.json({ status, signedApproval: request.action === 'approve_backup' ? 'signed reply' : undefined });
  });
  await show();
  await press('Approve backup on this device');
  await type('Backup approval request', 'signed request');
  expect(requests).toEqual([{ action: 'status' }]);
  await submit();
  expect(requests.at(-1)).toEqual({ action: 'approve_backup', request: 'signed request' });
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="Signed backup approval"]')?.value).toBe('signed reply');
});

test('first-screen restore can resume with only the local control API', async () => {
  const fetch = mockControl(() => Response.json({ status: {
    ...off, state: 'restoring', canEnable: false, canRestore: true, workspaceId: null,
  } }));
  await act(() => root.render(createElement(MemoryRouter, null, createElement(RestorePage))));
  expect(host.textContent).toContain('Restore your workspace');
  expect(host.textContent).toContain('Device name');
  expect(host.textContent).toContain('Review checkpoint');
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('an old device that learns the signed recovery shows it was replaced', async () => {
  mockControl(() => Response.json({ status: { ...off, state: 'superseded', canEnable: false } }));
  await show();
  expect(host.textContent).toContain('This device was replaced by a backup restore');
  expect(host.textContent).toContain('Continue using the device that restored this workspace.');
});

test('confirmation revokes a waiting device and discards the former approval draft', async () => {
  const primary = { deviceId: 'a'.repeat(64), name: 'This Mac', state: 'local' };
  const lost = { deviceId: 'b'.repeat(64), name: 'Lost Mac', state: 'waiting' };
  const requests: Array<{ url: string; body: BackupRequest | { action: 'revoke_device'; deviceId: string } }> = [];
  let removed = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as typeof requests[number]['body'];
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer local-test-token');
    requests.push({ url, body });
    if (body.action === 'revoke_device') {
      expect(url).toBe('/api/sync');
      expect(body.deviceId).toBe(lost.deviceId);
      removed = true;
      const { status } = fakeSync({ state: 'up_to_date', optedIn: true, workspaceId: workspace.id });
      return Response.json({ status, removal: 'c'.repeat(64) });
    }
    expect(url).toBe('/api/backup');
    const status = { ...off, devices: [primary, { ...lost, state: removed ? 'retired' : 'waiting' }] };
    if (body.action === 'enable' && removed) {
      expect(body.approvals).toBeUndefined();
      return Response.json({ status: { ...status, state: 'ready', canEnable: false }, kit: 'synthetic kit' });
    }
    if (body.action === 'enable') {
      return Response.json({ status, approvalDraft: { request: 'signed request', waitingDevices: [lost.name], devices: status.devices } });
    }
    return Response.json({ status });
  }));
  await show();
  expect(host.textContent).toContain('one person and their devices');
  expect(host.textContent).toContain('This device');
  await press('Turn on backup');
  await type('Recovery words', 'synthetic words');
  await submit();
  await type('Signed approvals, one per line', 'old reply');
  await press('Remove this device');
  const dialog = document.body.querySelector('[role="alertdialog"]');
  expect(dialog?.textContent).toContain('Work on it that never reached another device will be lost.');
  expect(removed).toBe(false);
  await act(() => {
    const confirm = [...(dialog?.querySelectorAll('button') ?? [])].find((item) => item.textContent === 'Remove this device');
    if (!confirm) throw new Error('The loss confirmation did not open');
    confirm.click();
  });
  expect(removed).toBe(true);
  expect(host.textContent).toContain('Retired');
  expect(host.textContent).not.toContain('Signed approvals, one per line');
  expect(requests.filter(({ body }) => body.action === 'enable')).toHaveLength(1);
  await submit();
  expect(host.textContent).toContain('I saved the kit');
});

test('a stale checkpoint opens a dated read-only copy with separate local content reads', async () => {
  const empty = { ...off, canEnable: false, canRestore: true, workspaceId: null };
  const checkpoint = { generation: 4, digest: 'a'.repeat(64) };
  const checkpointAt = 1_750_000_000_000;
  const requests: BackupRequest[] = [];
  mockControl((request) => {
    requests.push(request);
    const status = request.action === 'status' ? empty : { ...empty, state: 'restoring' };
    if (request.action === 'preview_restore')
      return Response.json({ status, recoveryPreview: { checkpoint, checkpointAt, canDeclareLoss: false } });
    if (request.action === 'open_recovered_copy')
      return Response.json({ status, recoveredCopy: { workspaceId: workspace.id, checkpointAt } });
    if (request.action === 'read_recovered_copy' && request.read.kind === 'query')
      return Response.json({ status, recoveredValue: { rows: [], files: [{ path: 'test.md', text: 'Recovered text' }], cursor: null } });
    if (request.action === 'read_recovered_copy' && request.read.kind === 'files')
      return Response.json({ status, recoveredValue: [{ storageId: 'example', size: 8, name: 'Recovered invoice' }] });
    return Response.json({ status });
  });
  await show(null);
  await press('Restore from a kit');
  await type('Device name', 'Fresh Mac');
  await type('Recovery kit', 'synthetic kit');
  await submit();
  await press('Open read-only copy');
  expect(host.textContent).toContain('Read-only recovered copy');
  expect(host.textContent).toContain('Recovered text');
  expect(host.querySelector('time')?.dateTime).toBe(new Date(checkpointAt).toISOString());
  expect(host.textContent).not.toContain('Restore this checkpoint');
  await press('Attachments');
  expect(host.textContent).toContain('Recovered invoice');
  expect(host.textContent).toContain('Read-only recovered copy');
  expect(requests.some((request) => request.action === 'declare_total_loss')).toBe(false);
  await press('Close copy');
  expect(requests.at(-1)).toEqual({ action: 'close_recovered_copy' });
  expect(host.textContent).not.toContain('Read-only recovered copy');
});
