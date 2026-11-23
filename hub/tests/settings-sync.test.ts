// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { SettingsSync } from '../src/sync/SettingsSync';
import { SYNC_ERRORS } from '../src/sync/controls';
import { ARTIFACTS, fakeSync, fakeSyncFetch, HTTP_ERRORS, SOURCE_ENROLLMENT_ERRORS, TEST_TOKEN, WORKSPACE } from './helpers/sync-control';

const auth = vi.hoisted(() => ({ deviceSync: true, getAccessToken: async () => '' }));
const client = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../src/auth/index', () => ({ useAuth: () => auth }));
vi.mock('../src/backend/react', () => ({ useConvex: () => client }));

let root: Root;
let host: HTMLElement;
let copy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  auth.deviceSync = true;
  auth.getAccessToken = async () => TEST_TOKEN;
  client.query.mockReset();
  copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const owner = { id: WORKSPACE, owner: true, admin: true };
const live = { state: 'up_to_date', optedIn: true, workspaceId: WORKSPACE, userId: 'signed-user' } as const;

function useFake(fake: ReturnType<typeof fakeSync>) {
  vi.stubGlobal('fetch', fakeSyncFetch(fake));
  client.query.mockImplementation(async () => fake.user);
  return fake;
}

const button = (text: string, inElement: ParentNode = document) =>
  [...inElement.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
const field = (text: string) => {
  const label = [...host.querySelectorAll('label')].find((l) => l.textContent?.trim() === text);
  const input = label && document.getElementById(label.htmlFor);
  if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) throw new Error(`No field named ${text}`);
  return input;
};
const submit = () => act(() => {
  host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
});
const press = (text: string, inElement?: ParentNode) => act(() => {
  const control = button(text, inElement);
  if (!control) throw new Error(`No button named ${text}`);
  control.click();
});
const type = (label: string, value: string) => act(() => {
  const input = field(label);
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!;
  set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});

const Empty = null;
const show = (workspace: typeof owner | null = owner) => act(() => root.render(createElement(
  MemoryRouter, null, createElement(SettingsSync, { workspace: workspace ?? undefined }),
)));
const close = () => act(() => root.render(null));
const text = () => host.textContent;
const alerts = () => [...host.querySelectorAll('[role="alert"]')].map((p) => p.textContent);

test('hosted Settings sends no sync request and exposes no sync controls', async () => {
  auth.deviceSync = false;
  const fake = useFake(fakeSync());
  await show();
  expect(host.childElementCount).toBe(0);
  expect(fake.calls).toEqual([]);
});

test('a disabled rollout reads status once and neither renders nor polls', async () => {
  vi.useFakeTimers();
  const fake = useFake(fakeSync({ rolloutEnabled: false }));
  await show();
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(host.childElementCount).toBe(0);
  expect(fake.calls).toEqual([{ action: 'status' }]);
});

test.each([
  ['off', false, 'Off'],
  ['starting', false, 'Starting'],
  ['catching_up', false, 'Catching up'],
  ['up_to_date', false, 'Up to date'],
  ['offline_retrying', false, 'Offline, trying again'],
  ['removed', false, 'Removed from the workspace'],
  ['upgrade_required', false, 'This app needs an update'],
  ['off', true, 'Paused'],
] as const)('reads %s (paused %s) as %s', async (state, paused, message) => {
  useFake(fakeSync({ state, paused, optedIn: true, workspaceId: WORKSPACE }));
  await show();
  expect(host.querySelector('[role="status"] p')?.textContent).toBe(message);
});

const relayField = 'Preferred relay on this device';
const relayHelp = 'Uses the default relays.';
const relayRestart = 'Restart KRNL OS to use this relay.';
const relayUrl = 'https://relay.example.com';

test('status without relay fields keeps the relay controls hidden', async () => {
  useFake(fakeSync({ ...live, relayUrl: undefined, relayRestartRequired: undefined, syncPath: undefined }));
  await show();
  expect(text()).toContain('Up to date');
  expect(button('Relay settings')).toBeUndefined();
  expect(text()).not.toContain(relayField);
});

test('an unset relay shows the default before enrollment and can be saved', async () => {
  const fake = useFake(fakeSync());
  await show();
  await press('Relay settings');
  expect(field(relayField).value).toBe('');
  expect(text()).toContain(relayHelp);
  expect(button('Save relay')?.disabled).toBe(true);
  expect(text()).not.toContain(relayRestart);
  await type(relayField, ` ${relayUrl} `);
  await press('Save relay');
  expect(fake.calls.at(-1)).toEqual({ action: 'set_relay', relayUrl });
  expect(field(relayField).value).toBe(relayUrl);
  expect(text()).toContain(relayRestart);
  expect(text()).not.toContain('Through relay');
});

test('clearing a previously active relay saves null, while the last pull still shows its path', async () => {
  const fake = useFake(fakeSync({ ...live, relayUrl, syncPath: { kind: 'relay', host: 'relay.example.com' } }));
  await show();
  await press('Relay settings');
  await type(relayField, ' ');
  await press('Save relay');
  expect(fake.calls.at(-1)).toEqual({ action: 'set_relay', relayUrl: null });
  expect(field(relayField).value).toBe('');
  expect(text()).toContain(relayHelp);
  expect(text()).toContain(relayRestart);
  expect(text()).toContain('Through relay relay.example.com');
});

test.each(['http://relay.example.com', 'https://sample@relay.example.com', 'https://relay.example.com/path'])(
  'keeps %s available for editing after the core refuses it', async (invalidUrl) => {
    const fake = useFake(fakeSync({ ...live, relayUrl }));
    await show();
    await press('Relay settings');
    await type(relayField, invalidUrl);
    await press('Save relay');
    expect(fake.calls.at(-1)).toEqual({ action: 'set_relay', relayUrl: invalidUrl });
    expect(fake.status.relayUrl).toBe(relayUrl);
    expect(alerts()).toEqual([SYNC_ERRORS.invalid_relay_url]);
    expect(field(relayField).value).toBe(invalidUrl);
    expect(field(relayField).getAttribute('aria-invalid')).toBe('true');
    await type(relayField, 'https://alternate.example.com');
    expect(alerts()).toEqual([]);
  },
);

test('updates the path on each status poll, including clearing it without a completed pull', async () => {
  vi.useFakeTimers();
  const fake = useFake(fakeSync({ ...live, syncPath: { kind: 'direct' } }));
  await show();
  expect([...host.querySelectorAll('[role="status"] p')].map((p) => p.textContent)).toContain('Direct');
  fake.status.syncPath = { kind: 'relay', host: 'relay.example.com' };
  await act(() => vi.advanceTimersByTimeAsync(2500));
  expect(text()).toContain('Through relay relay.example.com');
  fake.status.syncPath = null;
  await act(() => vi.advanceTimersByTimeAsync(2500));
  expect(text()).not.toContain('Through relay');
  expect([...host.querySelectorAll('[role="status"] p')].map((p) => p.textContent)).not.toContain('Direct');
});

test('a paused profile can still show the path used during its last completed pull', async () => {
  useFake(fakeSync({ ...live, state: 'off', paused: true, syncPath: { kind: 'relay', host: 'relay.example.com' } }));
  await show();
  expect(text()).toContain('Paused');
  expect(text()).toContain('Through relay relay.example.com');
});

test('preserves a relay draft while the live status is polled', async () => {
  vi.useFakeTimers();
  const fake = useFake(fakeSync({ ...live, relayUrl }));
  await show();
  await press('Relay settings');
  await type(relayField, 'https://another.example.com');
  fake.status.syncPath = { kind: 'relay', host: 'relay.example.com' };
  await act(() => vi.advanceTimersByTimeAsync(2500));
  expect(field(relayField).value).toBe('https://another.example.com');
  expect(text()).toContain('Through relay relay.example.com');
});

test.each([
  ['catching_up', false, 'Catching up', 3, 2 * 1024 ** 2, null, '3 files still to arrive. 2 MB left to receive.'],
  ['catching_up', false, 'Catching up', 1, 0, null, '1 file still to arrive. Checking and saving files.'],
  ['offline_retrying', false, 'Offline, trying again', 1, 1024, 'disk_full', '1 file still to arrive. 1 KB left to receive.'],
  ['off', true, 'Paused', 1, 1, null, '1 file still to arrive. 1 byte left to receive.'],
] as const)('shows file progress while %s (paused %s)', async (state, paused, label, pendingFiles, pendingBytes, blockedReason, message) => {
  useFake(fakeSync({ ...live, state, paused, attachments: { pendingFiles, pendingBytes, blockedReason } }));
  await show();
  expect(host.querySelector('[role="status"] p')?.textContent).toBe(label);
  expect(text()).toContain(message);
  if (blockedReason) expect(text()).toContain('This device’s disk is full. Free up space to finish receiving files.');
});

test('clears attachment progress after a poll completes the files', async () => {
  vi.useFakeTimers();
  const fake = useFake(fakeSync({
    ...live, state: 'catching_up', attachments: { pendingFiles: 1, pendingBytes: 0, blockedReason: 'disk_full' },
  }));
  await show();
  expect(text()).toContain('Free up space');
  Object.assign(fake.status, {
    state: 'up_to_date', attachments: { pendingFiles: 0, pendingBytes: 0, blockedReason: null },
  });
  await act(() => vi.advanceTimersByTimeAsync(2600));
  expect(text()).toContain('Up to date');
  expect(text()).not.toContain('still to arrive');
  expect(text()).not.toContain('Free up space');
});

test.each([
  { state: 'removed', workspaceId: WORKSPACE },
  { state: 'upgrade_required', workspaceId: WORKSPACE },
  { state: 'catching_up', workspaceId: 'another-workspace' },
] as const)('hides file progress for terminal and other-workspace states %j', async (status) => {
  useFake(fakeSync({ ...live, ...status, attachments: { pendingFiles: 2, pendingBytes: 10, blockedReason: 'disk_full' } }));
  await show();
  expect(text()).not.toContain('still to arrive');
  expect(text()).not.toContain('Free up space');
});

test('an enabled Settings polls status and stops reading when closed', async () => {
  vi.useFakeTimers();
  const fake = useFake(fakeSync({ ...live, state: 'catching_up' }));
  await show();
  fake.status.state = 'up_to_date';
  await act(() => vi.advanceTimersByTimeAsync(2600));
  expect(text()).toContain('Up to date');
  await close();
  await act(() => vi.advanceTimersByTimeAsync(7600));
  expect(fake.calls).toEqual([{ action: 'status' }, { action: 'status' }]);
});

test('only the local owner can create, and another workspace cannot manage the enrollment', async () => {
  const fake = useFake(fakeSync());
  await show({ ...owner, owner: false });
  expect(button('Turn on device sync')).toBeUndefined();
  expect(text()).toContain('A workspace owner can turn on device sync.');
  await close();
  Object.assign(fake.status, { ...live, workspaceId: 'another-workspace' });
  await show();
  expect(text()).toContain(SYNC_ERRORS.workspace_already_enrolled);
  expect(button('Invite a person')).toBeUndefined();
  expect(button('Pause sync')).toBeUndefined();
});

test('a different workspace keeps the current enrollment visible while paused', async () => {
  const fake = useFake(fakeSync({ ...live, workspaceId: 'another-workspace', state: 'off', paused: true }));
  await show();
  expect(host.querySelector('[role="status"] p')?.textContent).toBe('Paused');
  expect(text()).toContain(SYNC_ERRORS.workspace_already_enrolled);
  expect(button('Turn on device sync')).toBeUndefined();
  expect(button('Resume sync')).toBeUndefined();
  expect(button('Leave device sync')).toBeUndefined();
  expect(fake.calls).toEqual([{ action: 'status' }]);
});

test('a device that permanently left sync stays removed after reopening Settings', async () => {
  const fake = useFake(fakeSync({ ...live, state: 'removed' }));
  await show();
  await close();
  await show();
  expect(host.querySelector('[role="status"] p')?.textContent).toBe('Removed from the workspace');
  expect(text()).toContain(SYNC_ERRORS.profile_left);
  expect(button('Turn on device sync')).toBeUndefined();
  expect(fake.calls).toEqual([{ action: 'status' }, { action: 'status' }]);
});

test('opt-in waits for relaunch, creates the workspace and acknowledges words only after confirmation', async () => {
  const fake = useFake(fakeSync({}, true));
  await show();
  await press('Turn on device sync');
  expect(text()).toContain('Quit and reopen KRNL OS with this same profile.');
  expect(fake.calls.map((r) => r.action)).toEqual(['status', 'opt_in']);
  expect(button('Turn on sync')).toBeUndefined();
  await close();
  fake.status.restartRequired = false;
  await show();
  await press('Turn on device sync');
  expect(button('Turn on sync')?.disabled).toBe(true);
  await type('Device name', '  Work Mac  ');
  await submit();
  expect(fake.calls.at(-1)).toEqual({ action: 'create', workspaceId: WORKSPACE, deviceName: 'Work Mac' });
  expect(text()).toContain(ARTIFACTS.recoveryWords);
  expect(text()).toContain('Anyone with them can recover your access.');
  await press('Copy recovery words');
  expect(copy).toHaveBeenCalledExactlyOnceWith(ARTIFACTS.recoveryWords);
  await close();
  await show();
  expect(text()).toContain(ARTIFACTS.recoveryWords);
  await press('I’ve saved my recovery words');
  expect(fake.calls.at(-1)).toEqual({ action: 'acknowledge_words' });
  await close();
  await show();
  expect(text()).not.toContain('Save your recovery words');
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
});

test('the inviter copies the invitation, reopens Settings, receives a request and sends the welcome', async () => {
  const fake = useFake(fakeSync(live));
  await show();
  await press('Invite a person');
  await submit();
  await press('Copy invitation');
  expect(copy).toHaveBeenLastCalledWith(ARTIFACTS.invitation);
  await close();
  await show();
  expect(field('Invitation').value).toBe(ARTIFACTS.invitation);
  await type('Join request', ARTIFACTS.request);
  await submit();
  expect(fake.calls.at(-1)).toEqual({ action: 'accept', request: ARTIFACTS.request });
  await press('Copy welcome message');
  expect(copy).toHaveBeenLastCalledWith(ARTIFACTS.welcome);
  await close();
  await show();
  await press('Get the same welcome message');
  expect(fake.calls.at(-1)).toEqual({ action: 'accept', request: ARTIFACTS.request });
  await press('Copy welcome message');
  expect(copy).toHaveBeenLastCalledWith(ARTIFACTS.welcome);
  await press('Done');
  expect(button('Invite a person')).toBeDefined();
});

test('a lost welcome response leaves the exact submitted request available after reopening Settings', async () => {
  const fake = useFake(fakeSync(live));
  await show();
  await press('Invite a person');
  await press('I have their join request');
  await type('Join request', ARTIFACTS.request);
  fake.failNext('unavailable');
  await submit();
  expect(alerts()).toEqual([SYNC_ERRORS.unavailable]);
  await close();
  await show();
  expect(field('Join request').value).toBe(ARTIFACTS.request);
  await submit();
  expect(fake.calls.filter((call) => call.action === 'accept')).toEqual([
    { action: 'accept', request: ARTIFACTS.request },
    { action: 'accept', request: ARTIFACTS.request },
  ]);
  expect(field('Welcome message').value).toBe(ARTIFACTS.welcome);
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
});

test.each([false, true])('pending words after a relaunch stay hidden until requested (paused %s)', async (paused) => {
  const fake = useFake(fakeSync({ ...live, paused, state: paused ? 'off' : 'up_to_date', recoveryWordsPending: true }));
  await show();
  expect(text()).toContain('Recovery words still need to be saved');
  expect(text()).not.toContain(ARTIFACTS.recoveryWords);
  expect(fake.calls).toEqual([{ action: 'status' }]);
  await press('Show recovery words');
  expect(fake.calls.at(-1)).toEqual({ action: 'read_pending_words' });
  expect(text()).toContain(ARTIFACTS.recoveryWords);
  await press('I’ve saved my recovery words');
  expect(fake.calls.at(-1)).toEqual({ action: 'acknowledge_words' });
  expect(fake.status.recoveryWordsPending).toBe(false);
  expect(text()).not.toContain(ARTIFACTS.recoveryWords);
  await close();
  auth.getAccessToken = async () => TEST_TOKEN;
  await show();
  expect(button('Show recovery words')).toBeUndefined();
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
});

test('null pending words means another window has already acknowledged them', async () => {
  const fake = useFake(fakeSync({ ...live, recoveryWordsPending: true }));
  await show();
  fake.status.recoveryWordsPending = false;
  await press('Show recovery words');
  expect(fake.calls.at(-1)).toEqual({ action: 'read_pending_words' });
  expect(alerts()).toEqual([]);
  expect(button('I’ve saved my recovery words')).toBeUndefined();
  expect(button('Show recovery words')).toBeUndefined();
});

test('join remains in catch-up until the queried account matches the signed user', async () => {
  vi.useFakeTimers();
  const fake = useFake(fakeSync({ ...live, state: 'catching_up' }));
  await show(Empty);
  expect(text()).toContain('Catching up');
  expect(client.query).not.toHaveBeenCalled();
  fake.status.state = 'up_to_date';
  await act(() => vi.advanceTimersByTimeAsync(2500));
  expect(client.query).toHaveBeenCalledOnce();
  expect(text()).toContain('Catching up');
  expect(text()).not.toContain('Up to date');
  expect(text()).not.toContain(fake.user.name);
  expect(host.querySelector('a[href$="/inbox"]')).toBeNull();
  fake.status.state = 'catching_up';
  fake.status.attachments = { pendingFiles: 1, pendingBytes: 0, blockedReason: null };
  fake.user = { _id: 'signed-user', name: 'New member' };
  await act(() => vi.advanceTimersByTimeAsync(2600));
  expect(text()).toContain('Catching up');
  expect(text()).toContain('Signed in as New member.');
  expect(text()).toContain('1 file still to arrive. Checking and saving files.');
  expect(host.querySelector('a[href$="/inbox"]')).toBeNull();
  fake.status.state = 'up_to_date';
  fake.status.attachments = { pendingFiles: 0, pendingBytes: 0, blockedReason: null };
  await act(() => vi.advanceTimersByTimeAsync(2600));
  expect(text()).toContain('Up to date');
  expect(text()).toContain('Signed in as New member.');
  expect(host.querySelector('a[href$="/inbox"]')?.textContent).toBe('Open workspace');
});

test('an empty profile enters an invitation, saves its recovery words, sends its request and joins', async () => {
  const fake = useFake(fakeSync());
  await show(Empty);
  await press('Join with an invitation');
  await type('Invitation', ARTIFACTS.invitation);
  await type('Your name', 'New Member');
  await type('Device name', 'New Mac');
  await submit();
  expect(fake.calls.at(-1)).toEqual({
    action: 'accept', invitation: ARTIFACTS.invitation, personName: 'New Member', deviceName: 'New Mac',
  });
  expect(button('Copy join request')).toBeUndefined();
  await press('I’ve saved my recovery words');
  await press('Copy join request');
  expect(copy).toHaveBeenLastCalledWith(ARTIFACTS.request);
  await close();
  await show(Empty);
  await type('Welcome message', ARTIFACTS.welcome);
  await submit();
  expect(fake.calls.at(-1)).toEqual({ action: 'accept', welcome: ARTIFACTS.welcome });
  expect(text()).toContain('Catching up');
});

test('pairing on the enrolled device restarts from the offer and approves only after comparison', async () => {
  const fake = useFake(fakeSync(live));
  await show();
  await press('Add another device');
  await submit();
  await close();
  await show();
  expect(button('Copy pairing offer')).toBeUndefined();
  await press('Add another device');
  await submit();
  await press('Copy pairing offer');
  expect(copy).toHaveBeenLastCalledWith(ARTIFACTS.offer);
  await type('Pairing request', ARTIFACTS.pairingRequest);
  await submit();
  await press('Copy pairing challenge');
  expect(copy).toHaveBeenLastCalledWith(ARTIFACTS.challenge);
  await type('Pairing answer', ARTIFACTS.answer);
  await submit();
  expect(text()).toContain(ARTIFACTS.code);
  expect(button('Approve device')?.disabled).toBe(true);
  await submit();
  expect(fake.calls.at(-1)?.action).toBe('pair_compare');
  await act(() => host.querySelector<HTMLElement>('[role="checkbox"]')!.click());
  expect(button('Approve device')?.disabled).toBe(false);
  await submit();
  expect(fake.calls.at(-1)).toEqual({ action: 'pair_approve', code: ARTIFACTS.code });
  await press('Copy pairing approval');
  expect(copy).toHaveBeenLastCalledWith(ARTIFACTS.approval);
});

test('the receiving device sees the same code and completes pairing with the approval', async () => {
  const fake = useFake(fakeSync({ optedIn: true }));
  await show(Empty);
  await press('Pair this device');
  await type('Pairing offer', ARTIFACTS.offer);
  await type('Device name', 'Spare Mac');
  await submit();
  await press('Copy pairing request');
  expect(copy).toHaveBeenLastCalledWith(ARTIFACTS.pairingRequest);
  await type('Pairing challenge', ARTIFACTS.challenge);
  await submit();
  expect(text()).toContain(ARTIFACTS.code);
  await press('Copy pairing answer');
  expect(copy).toHaveBeenLastCalledWith(ARTIFACTS.answer);
  await type('Pairing approval', ARTIFACTS.approval);
  await submit();
  expect(fake.calls.at(-1)).toEqual({ action: 'pair_accept', approval: ARTIFACTS.approval });
  expect(text()).toContain('Catching up');
});

test('a live device helps recover by exchanging information and a welcome, without the recovery words', async () => {
  const fake = useFake(fakeSync(live));
  await show();
  await press('Help recover a device');
  await submit();
  await press('Copy workspace recovery information');
  expect(copy).toHaveBeenLastCalledWith(ARTIFACTS.recovery);
  await type('Recovery request', ARTIFACTS.recoveryRequest);
  await submit();
  expect(fake.calls.at(-1)).toEqual({ action: 'recover', request: ARTIFACTS.recoveryRequest });
  await press('Copy welcome message');
  expect(copy).toHaveBeenLastCalledWith(ARTIFACTS.welcome);
});

test('recovery requires the words on the new device and clears them after the request is made', async () => {
  const fake = useFake(fakeSync({ optedIn: true }));
  await show(Empty);
  await press('Recover with your words');
  await type('Workspace recovery information', ARTIFACTS.recovery);
  await type('Your recovery words', ARTIFACTS.recoveryWords);
  await type('Device name', 'New Mac');
  await submit();
  expect(fake.calls.at(-1)).toEqual({
    action: 'recover', recovery: ARTIFACTS.recovery, recoveryWords: ARTIFACTS.recoveryWords, deviceName: 'New Mac',
  });
  expect(text()).not.toContain(ARTIFACTS.recoveryWords);
  await press('Copy recovery request');
  expect(copy).toHaveBeenLastCalledWith(ARTIFACTS.recoveryRequest);
  await type('Welcome message', ARTIFACTS.welcome);
  await submit();
  expect(fake.calls.at(-1)).toEqual({ action: 'recover', welcome: ARTIFACTS.welcome });
  expect(text()).toContain('Catching up');
});

test('pause and resume update the status and leaving requires a confirmation', async () => {
  const fake = useFake(fakeSync(live));
  fake.user = { _id: 'signed-user', name: 'Workspace owner' };
  await show();
  await press('Pause sync');
  expect(fake.calls.at(-1)).toEqual({ action: 'pause', paused: true });
  expect(text()).toContain('Paused');
  await close();
  await show(Empty);
  await press('Resume sync');
  expect(fake.calls.at(-1)).toEqual({ action: 'pause', paused: false });
  expect(text()).toContain('Up to date');
  await press('Leave device sync');
  const dialog = document.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain('The workspace data already on this device stays here.');
  expect(dialog.textContent).toContain('permanently stop sending and receiving workspace changes');
  expect(fake.calls.at(-1)?.action).not.toBe('leave');
  await press('Cancel', dialog);
  expect(fake.calls.at(-1)?.action).not.toBe('leave');
  await press('Leave device sync');
  await press('Leave device sync', document.querySelector('[role="alertdialog"]')!);
  expect(fake.calls.at(-1)).toEqual({ action: 'leave' });
  expect(text()).toContain('Removed from the workspace');
});

test.each((Object.keys(HTTP_ERRORS) as Array<keyof typeof HTTP_ERRORS>).filter((code) => !(code in SOURCE_ENROLLMENT_ERRORS)))('renders a %s failure in the step and stays open for a retry', async (code) => {
  const fake = useFake(fakeSync(live));
  await show();
  await press('Invite a person');
  fake.failNext(code);
  await submit();
  expect(alerts()).toEqual([SYNC_ERRORS[code]]);
  await submit();
  expect(alerts()).toEqual([]);
  expect(field('Invitation').value).toBe(ARTIFACTS.invitation);
});

test.each(Object.keys(SOURCE_ENROLLMENT_ERRORS) as Array<keyof typeof SOURCE_ENROLLMENT_ERRORS>)('explains %s and keeps the enrollment form ready to retry', async (code) => {
  const fake = useFake(fakeSync({ optedIn: true }));
  await show();
  await press('Turn on device sync');
  await type('Device name', 'My Mac');
  const message = 'Reopen the chosen workspace and try turning on sync again.';
  fake.failNext(code, 'create', { message });
  await submit();
  const create = { action: 'create', workspaceId: WORKSPACE, deviceName: 'My Mac' };
  expect(fake.calls.at(-1)).toEqual(create);
  expect(alerts()).toEqual([message]);
  expect(field('Device name').value).toBe('My Mac');
  expect(button('Turn on sync')?.disabled).toBe(false);
  expect(fake.status.state).toBe('off');
  await submit();
  expect(fake.calls.at(-1)).toEqual(create);
  expect(alerts()).toEqual([]);
});

test('the expiry refusal keeps the pasted field available for correction', async () => {
  useFake(fakeSync({ optedIn: true }));
  await show(Empty);
  await press('Join with an invitation');
  await type('Invitation', 'expired paste');
  await type('Your name', 'New Member');
  await type('Device name', 'New Mac');
  await submit();
  expect(field('Invitation').value).toBe('expired paste');
  expect(alerts()).toEqual([SYNC_ERRORS.profile_conflict]);
});
