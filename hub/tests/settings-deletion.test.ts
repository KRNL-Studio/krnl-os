// The deletion dialogs in Settings, rendered for real with the backend, auth and workspace hooks mocked: the hosted
// "Sign in again" path as on main, and the desktop app's system authentication followed by one retry.
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ConvexError } from 'convex/values';
import { getFunctionName, type FunctionReference } from 'convex/server';
import localProfile from '../src/pages/localProfileConfirm.txt?raw';
import { NO_EMAIL_CONFIRM } from '../shared/deletion';

// A document for React to render into.
const dom = await vi.hoisted(async () => {
  const { Window } = await import('happy-dom');
  const window = new Window({ url: 'http://localhost/settings' });
  // What Node lacks comes from the window: its classes as they are, its functions bound to it.
  const names = new Set([
    ...Object.getOwnPropertyNames(window),
    ...Object.getOwnPropertyNames(Object.getPrototypeOf(window)),
  ]);
  for (const name of names) {
    if (name in globalThis || name === 'constructor') continue;
    const value: unknown = Reflect.get(window, name);
    const own = typeof value === 'function' && !/^[A-Z]/.test(name) ? (value as () => unknown).bind(window) : value;
    Object.defineProperty(globalThis, name, { value: own, configurable: true, writable: true });
  }
  Object.assign(globalThis, { window });
  return window;
});

const REAUTH = 'Sign in again to confirm. Deleting needs a sign-in from the last 10 minutes.';
const AT = Date.now() + 86_400_000;

const ui = vi.hoisted(() => {
  type Workspace = { name: string; _id: string; deletion?: { at: number } };
  const listeners = new Set<() => void>();
  let workspace: Workspace = { name: 'KRNL', _id: 'ws1' };
  return {
    calls: {} as Record<string, ReturnType<typeof vi.fn>>,
    preview: { email: '', blockers: [], alone: [], deletion: null },
    useAuth: undefined as undefined | typeof import('../desktop/authkit').useAuth,
    reauthenticate: undefined as undefined | ReturnType<typeof vi.fn>,
    home: undefined as undefined | { id: string; hostType: string; authMode: string },
    toast: vi.fn(),
    retryFailed: vi.fn(),
    workspace: () => workspace,
    setWorkspace: (next: Workspace) => {
      workspace = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

// Mock the modules the app's tsconfig resolves to from src/.
vi.mock('../src/backend/react', () => ({
  useConvex: () => ({ retryFailed: ui.retryFailed }),
  useMutation: (ref: FunctionReference<'mutation'>) => (args: unknown) => ui.calls[getFunctionName(ref)](args),
  useQuery: (ref: FunctionReference<'query'>) =>
    getFunctionName(ref) === 'accountDeletion:preview' ? ui.preview : undefined,
}));
vi.mock('../src/auth/index', () => ({ useAuth: () => ui.useAuth?.() ?? { reauthenticate: ui.reauthenticate } }));
vi.mock('../src/homes/context', async (original) => ({
  ...(await original<typeof import('../src/homes/context')>()),
  useHomesContext: () => (ui.home ? { home: ui.home } : null),
}));
vi.mock('../src/shell/workspace', () => ({
  // Read through useSyncExternalStore, as the app's own client does, so a schedule's write renders first.
  useWorkspace: () => ({
    workspace: useSyncExternalStore(ui.subscribe, ui.workspace),
    me: { kind: 'human', role: 'owner' },
  }),
}));
vi.mock('../src/shell/ClosingBanner', () => ({
  CancelWorkspaceDeletion: () =>
    createElement(
      'button',
      { onClick: () => ui.setWorkspace({ ...ui.workspace(), deletion: undefined }) },
      'Cancel deletion',
    ),
}));
vi.mock('react-router', () => {
  const params = new URLSearchParams();
  const setParams = () => {};
  return { useLocation: () => ({ pathname: '/settings' }), useSearchParams: () => [params, setParams] };
});
vi.mock('../src/components/texture/TextureField', () => ({ TextureField: () => null }));
vi.mock('sonner', () => ({ toast: { success: ui.toast, error: vi.fn() } }));
vi.mock('../src/components/ui/dialog', () => {
  const part = (tag: string) => (props: { children?: unknown }) => createElement(tag, null, props.children as never);
  return {
    Dialog: (props: { open: boolean; children?: unknown }) =>
      props.open ? createElement('div', { role: 'dialog' }, props.children as never) : null,
    DialogContent: part('div'),
    DialogHeader: part('div'),
    DialogFooter: part('div'),
    DialogTitle: part('h2'),
    DialogDescription: part('p'),
  };
});

const { DeleteAccount, DeleteWorkspace, LINUX_AUTH_HELP } = await import('../src/pages/SettingsDeletion');

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  ui.calls = {};
  ui.preview = { email: '', blockers: [], alone: [], deletion: null };
  ui.reauthenticate = undefined;
  ui.useAuth = undefined;
  ui.home = undefined;
  Reflect.deleteProperty(dom, '__KRNL_LOCAL__');
  ui.toast.mockReset();
  ui.retryFailed.mockReset();
  ui.setWorkspace({ name: 'KRNL', _id: 'ws1' });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  dom.sessionStorage.clear();
  vi.unstubAllGlobals();
});

const reauth = () => new ConvexError({ code: 'reauth', message: REAUTH });
const dialog = () => document.querySelector('[role="dialog"]');
/** A button in the open dialog, or on the page while none is open. */
const button = (text: string) =>
  [...(dialog() ?? document).querySelectorAll('button')].find((b) => b.textContent === text);
const alert = () => dialog()?.querySelector('p[role="alert"]')?.textContent ?? null;
/** A calm line in the dialog: the next step, or what to do about it. Never red. */
const note = () => dialog()?.querySelector('p[role="status"]') ?? null;
const input = () => dialog()!.querySelector('input')!;
const label = () => dialog()!.querySelector('label')!.textContent;

async function show(component: () => unknown, open: string) {
  await act(() => root.render(createElement(component as never)));
  await press(open);
}

async function type(value: string) {
  await act(() => {
    const field = input();
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new dom.Event('input', { bubbles: true }));
  });
}

async function enter() {
  await act(() => {
    dialog()!
      .querySelector('form')!
      .dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }));
  });
}

async function press(text: string) {
  await act(() => button(text)!.click());
}

/** A system prompt the test finishes, and the signal the dialog gave it. */
function prompt() {
  let finish!: () => void;
  let fail!: (e: unknown) => void;
  const fn = vi.fn(
    (signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
        signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')));
      }),
  );
  ui.reauthenticate = fn;
  return {
    fn,
    signal: () => fn.mock.calls.at(-1)![0]!,
    finish: () => act(() => finish()),
    fail: (e: unknown) => act(() => fail(e)),
  };
}

const workspace = {
  name: 'workspace',
  component: DeleteWorkspace,
  open: 'Delete workspace',
  submit: 'Delete workspace',
  path: 'workspaceDeletion:schedule',
  value: 'KRNL',
  args: { workspaceId: 'ws1', confirm: 'KRNL' },
  result: { at: AT },
};
const account = {
  name: 'local profile',
  component: DeleteAccount,
  open: 'Delete local profile',
  submit: 'Delete local profile',
  path: 'accountDeletion:schedule',
  value: localProfile.trim(),
  args: { confirm: localProfile.trim() },
  result: { at: AT },
};

test.each([workspace, account])(
  'desktop $name: a reauth refusal offers system authentication, then sends the same value once more',
  async (c) => {
    const os = prompt();
    const schedule = vi.fn().mockRejectedValueOnce(reauth()).mockResolvedValueOnce(c.result);
    ui.calls[c.path] = schedule;
    await show(c.component, c.open);
    await type(c.value);
    await press(c.submit);
    expect(schedule).toHaveBeenCalledExactlyOnceWith(c.args);
    // The system's own check is the next step, not a failure: a muted line, not a red alert.
    expect(alert()).toBeNull();
    expect(note()?.textContent).toBe('Confirm it is you with system authentication.');
    expect(note()?.className).not.toContain('danger');
    expect(button('Sign in again')).toBeUndefined();
    await press('Use system authentication');
    expect(os.fn).toHaveBeenCalledTimes(1);
    expect(os.signal()).toBeInstanceOf(AbortSignal);
    expect(button('Authenticating…')?.disabled).toBe(true);
    expect(schedule).toHaveBeenCalledTimes(1);
    await os.finish();
    expect(schedule).toHaveBeenCalledTimes(2);
    expect(schedule).toHaveBeenLastCalledWith(c.args);
    expect(os.fn).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  },
);

test.each([workspace, account])(
  'desktop $name: editing while the prompt is up stops it and sends nothing',
  async (c) => {
    const os = prompt();
    const schedule = vi.fn().mockRejectedValueOnce(reauth());
    ui.calls[c.path] = schedule;
    await show(c.component, c.open);
    await type(c.value);
    await press(c.submit);
    await press('Use system authentication');
    await type(`${c.value}x`);
    expect(os.signal().aborted).toBe(true);
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(alert()).toBeNull();
    // The value no longer matches, so neither button can send it.
    expect(button(c.submit)?.disabled).toBe(true);
    expect(button('Use system authentication')).toBeUndefined();
    expect(dialog()).not.toBeNull();
  },
);

test.each([workspace, account])('desktop $name: Cancel while the prompt is up stops it and closes', async (c) => {
  const os = prompt();
  const schedule = vi.fn().mockRejectedValueOnce(reauth());
  ui.calls[c.path] = schedule;
  await show(c.component, c.open);
  await type(c.value);
  await press(c.submit);
  await press('Use system authentication');
  expect(button('Cancel')?.disabled).toBe(false);
  await press('Cancel');
  expect(os.signal().aborted).toBe(true);
  expect(dialog()).toBeNull();
  expect(schedule).toHaveBeenCalledTimes(1);
});

test.each([workspace, account])('desktop $name: a refused prompt shows its words and can be tried again', async (c) => {
  const os = prompt();
  const schedule = vi.fn().mockRejectedValueOnce(reauth()).mockResolvedValueOnce(c.result);
  ui.calls[c.path] = schedule;
  await show(c.component, c.open);
  await type(c.value);
  await press(c.submit);
  await press('Use system authentication');
  await os.fail(new Error('OS authentication did not complete. Try again.'));
  expect(alert()).toBe('OS authentication did not complete. Try again.');
  expect(schedule).toHaveBeenCalledTimes(1);
  // Enter now does what the button in front of the person does: the prompt, not a second refused call.
  await enter();
  expect(os.fn).toHaveBeenCalledTimes(2);
  expect(schedule).toHaveBeenCalledTimes(1);
  await os.finish();
  expect(schedule).toHaveBeenCalledTimes(2);
  expect(dialog()).toBeNull();
});

test.each([
  {
    ...workspace,
    code: 'linux_policy_missing',
    message: 'The KRNL OS polkit policy is missing.',
    guidance: 'The .deb sets that up; for an AppImage, an administrator sets it up once.',
    link: ['How to set it up', LINUX_AUTH_HELP],
  },
  {
    ...account,
    code: 'linux_auth_session_unavailable',
    message: 'System authentication is unavailable in this Linux session.',
    guidance: 'Open KRNL OS from your desktop login, then try again.',
    link: ['What to do', `${LINUX_AUTH_HELP}#when-settings-cannot-authenticate`],
  },
])('desktop $name: $code shows Linux guidance and does not schedule deletion', async (c) => {
  const os = prompt();
  const schedule = vi.fn().mockRejectedValueOnce(reauth());
  ui.calls[c.path] = schedule;
  await show(c.component, c.open);
  await type(c.value);
  await press(c.submit);
  await press('Use system authentication');
  await os.fail(new ConvexError({ code: c.code, message: c.message }));
  // Said calmly, with what to do and where it is explained: nothing went wrong that the person did.
  expect(alert()).toBeNull();
  expect(note()?.textContent).toContain('Nothing was deleted.');
  expect(note()?.textContent).toContain(c.guidance);
  // The plain thing, not "this copy of KRNL OS"; and the size of the dialog's other notes.
  expect(note()?.textContent).not.toMatch(/copy of/i);
  expect(note()?.className).toContain('text-xs');
  expect(note()?.className).not.toContain('text-base');
  const link = note()?.querySelector('a');
  expect([link?.textContent, link?.getAttribute('href')]).toEqual(c.link);
  // Guidance, not a mistake in what was typed: the field is not marked invalid, and it points at the note.
  expect(input().getAttribute('aria-invalid')).toBe('false');
  expect(input().getAttribute('aria-describedby')).toBe(note()?.id);
  expect(button('Sign in again')).toBeUndefined();
  expect(schedule).toHaveBeenCalledExactlyOnceWith(c.args);
  await enter();
  expect(os.fn).toHaveBeenCalledTimes(2);
  expect(schedule).toHaveBeenCalledTimes(1);
  await press('Cancel');
  expect(os.signal().aborted).toBe(true);
});

test('desktop: Enter sends the typed value first, and Enter while composing is held back', async () => {
  const os = prompt();
  const schedule = vi.fn().mockRejectedValueOnce(reauth());
  ui.calls[workspace.path] = schedule;
  await show(workspace.component, workspace.open);
  await type('KRNL');
  const composing = new dom.KeyboardEvent('keydown', {
    key: 'Enter',
    isComposing: true,
    bubbles: true,
    cancelable: true,
  });
  await act(() => input().dispatchEvent(composing));
  expect(composing.defaultPrevented).toBe(true);
  const plain = new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  await act(() => input().dispatchEvent(plain));
  expect(plain.defaultPrevented).toBe(false);
  await enter();
  expect(schedule).toHaveBeenCalledExactlyOnceWith(workspace.args);
  expect(os.fn).not.toHaveBeenCalled();
  await enter();
  expect(os.fn).toHaveBeenCalledTimes(1);
  expect(schedule).toHaveBeenCalledTimes(1);
});

test('hosted: a reauth refusal shows the server words and Sign in again, and Enter asks the server again', async () => {
  ui.preview = { email: 'rohit@example.test', blockers: [], alone: [], deletion: null };
  const schedule = vi.fn().mockRejectedValue(reauth());
  ui.calls['accountDeletion:schedule'] = schedule;
  await show(DeleteAccount, 'Delete account');
  expect(label()).toBe('Type your email address, rohit@example.test, to confirm');
  await type('Rohit@Example.test');
  await press('Delete account');
  expect(schedule).toHaveBeenCalledExactlyOnceWith({ confirm: 'Rohit@Example.test' });
  expect(alert()).toBe(REAUTH);
  expect(button('Sign in again')).toBeDefined();
  expect(button('Use system authentication')).toBeUndefined();
  await enter();
  expect(schedule).toHaveBeenCalledTimes(2);
  expect(button('Sign in again')).toBeDefined();
  await press('Cancel');
  expect(dialog()).toBeNull();
});

test('hosted: an account without an email types the words the server asks for', async () => {
  const schedule = vi.fn().mockResolvedValue({ at: AT });
  ui.calls['accountDeletion:schedule'] = schedule;
  await show(DeleteAccount, 'Delete account');
  expect(label()).toBe(`Type ${NO_EMAIL_CONFIRM} to confirm`);
  // The desktop's words are not the hosted ones, and the server does not fold case.
  await type(localProfile.trim());
  expect(button('Delete account')?.disabled).toBe(true);
  await type(NO_EMAIL_CONFIRM.toLowerCase());
  expect(button('Delete account')?.disabled).toBe(true);
  await type(` ${NO_EMAIL_CONFIRM} `);
  expect(button('Delete account')?.disabled).toBe(false);
  await press('Delete account');
  expect(schedule).toHaveBeenCalledExactlyOnceWith({ confirm: ` ${NO_EMAIL_CONFIRM} ` });
});

test('desktop: a profile without an email types the words in the shared file', async () => {
  ui.reauthenticate = vi.fn();
  ui.calls['accountDeletion:schedule'] = vi.fn();
  await show(DeleteAccount, 'Delete local profile');
  expect(label()).toBe(`Type ${localProfile.trim()} to confirm`);
  await type(localProfile.trim().toLowerCase());
  expect(button('Delete local profile')?.disabled).toBe(true);
  await type(` ${localProfile.trim()} `);
  expect(button('Delete local profile')?.disabled).toBe(false);
});

test.each([
  ['hosted', undefined],
  ['desktop', vi.fn()],
])('%s: after a workspace is scheduled, cancelling its deletion does not open the dialog again', async (_, os) => {
  ui.reauthenticate = os;
  // The app's client renders the write before the mutation's promise settles (backend/client.ts).
  let finish!: (result: { at: number }) => void;
  const scheduled = new Promise<{ at: number }>((resolve) => {
    finish = resolve;
  });
  ui.calls[workspace.path] = vi.fn(() => {
    ui.setWorkspace({ ...ui.workspace(), deletion: { at: AT } });
    return scheduled;
  });
  await show(workspace.component, workspace.open);
  await type('KRNL');
  await press('Delete workspace');
  expect(dialog()).toBeNull();
  expect(ui.toast).not.toHaveBeenCalled();
  await act(() => finish({ at: AT }));
  expect(ui.toast).toHaveBeenCalledTimes(1);
  await press('Cancel deletion');
  expect(button('Delete workspace')).toBeDefined();
  expect(dialog()).toBeNull();
});

test('workspace settings hide cancellation once the deadline has passed', async () => {
  ui.setWorkspace({ ...ui.workspace(), deletion: { at: Date.now() - 1 } });
  await act(() => root.render(createElement(DeleteWorkspace)));
  expect(button('Cancel deletion')).toBeUndefined();
  expect(host.textContent).toContain('It can no longer be cancelled');
});

// Every page gets a home from HomesRoot, and outside the desktop window that home is called local too.
const LOCAL_HOME = { id: 'local', hostType: 'local', authMode: 'local' };

test('in a browser the delete dialog speaks of invite codes and other owners, though its home is called local', async () => {
  ui.home = LOCAL_HOME;
  await show(DeleteWorkspace, 'Delete workspace');
  expect(dialog()!.textContent).toContain('device keys and invite codes stop, and any owner can cancel');
  expect(dialog()!.textContent).not.toContain('you can cancel');
});

test('in the desktop window on this computer the delete dialog speaks to one person', async () => {
  Reflect.set(dom, '__KRNL_LOCAL__', {});
  ui.reauthenticate = vi.fn();
  ui.home = LOCAL_HOME;
  await show(DeleteWorkspace, 'Delete workspace');
  expect(dialog()!.textContent).toContain('its device keys stop, and you can cancel');
  expect(dialog()!.textContent).not.toContain('invite codes');
});

test('in the desktop window on a server the delete dialog speaks of invite codes and other owners', async () => {
  Reflect.set(dom, '__KRNL_LOCAL__', {});
  ui.reauthenticate = vi.fn();
  ui.home = { id: 'vps-1', hostType: 'vps', authMode: 'token' };
  await show(DeleteWorkspace, 'Delete workspace');
  expect(dialog()!.textContent).toContain('device keys and invite codes stop, and any owner can cancel');
});

// Mount the auth provider Vite actually serves in both the desktop window and a hosted browser.
async function renderBundle(desktop: boolean, canDelete = true) {
  vi.resetModules();
  if (desktop) Reflect.set(dom, '__KRNL_LOCAL__', { token: 'fixture' });
  const fetcher = vi
    .fn()
    .mockResolvedValue(Response.json({ user: { id: 'owner' }, accessToken: 'fixture', expiresAt: AT, canDelete }));
  vi.stubGlobal('fetch', fetcher);
  const { AuthProvider, useAuth } = await import('../desktop/authkit');
  ui.useAuth = useAuth;
  await act(async () => {
    root.render(
      createElement(AuthProvider, {
        children: [
          createElement(DeleteWorkspace, { key: 'workspace' }),
          createElement(DeleteAccount, { key: 'account' }),
        ],
      }),
    );
  });
  return fetcher;
}

test('a hosted core uses the account and workspace wording and offers a browser sign-in', async () => {
  ui.home = LOCAL_HOME;
  const fetcher = await renderBundle(false);
  expect(host.textContent).toContain('Everything in it goes, for everyone. Export it first to keep a copy');
  expect(host.textContent).not.toContain('local profile');
  await press('Delete account');
  expect(dialog()!.textContent).toContain('Delete your account?');
  expect(dialog()!.textContent).not.toContain('and so is your sign-in');
  expect(label()).toBe(`Type ${NO_EMAIL_CONFIRM} to confirm`);
  await press('Cancel');
  await press('Delete workspace');
  expect(dialog()!.textContent).toContain('any owner can cancel');
  ui.calls[workspace.path] = vi.fn().mockRejectedValue(reauth());
  await type('KRNL');
  await enter();
  expect(button('Sign in again')).toBeDefined();
  expect(button('Use system authentication')).toBeUndefined();
  const assign = vi.spyOn(dom.location, 'assign').mockImplementation(() => {});
  await press('Sign in again');
  expect(assign).toHaveBeenCalledExactlyOnceWith('/auth/sign-in?again=1');
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/auth/token']);
  await act(() => root.unmount());
  root = createRoot(host);
  dom.happyDOM.setURL('http://localhost/');
  const replace = vi.spyOn(dom.location, 'replace').mockImplementation(() => {});
  await renderBundle(false);
  expect(replace).toHaveBeenCalledExactlyOnceWith('/settings?confirm=delete-workspace');
  dom.happyDOM.setURL('http://localhost/settings');
});

test.each([
  [LOCAL_HOME, /Deletes it from this (Mac|computer) only/],
  [{ id: 'vps-1', hostType: 'vps', authMode: 'token' }, /Deletes it on the server this home runs on/],
] as const)('the desktop bundle keeps its own deletion prompts on %o', async (home, where) => {
  ui.home = home;
  await renderBundle(true);
  expect(host.textContent).toMatch(where);
  await press('Delete local profile');
  expect(label()).toBe(`Type ${localProfile.trim()} to confirm`);
  await press('Cancel');
  ui.calls[workspace.path] = vi.fn().mockRejectedValue(reauth());
  await press('Delete workspace');
  await type('KRNL');
  await enter();
  expect(button('Use system authentication')).toBeDefined();
});

test('a dashboard-only core has no way to sign in again for deletion', async () => {
  await renderBundle(false, false);
  expect(host.textContent).not.toContain('Delete');
});

test('keeping an account clears workspace errors from the lock before the workspace reopens', async () => {
  const { AccountClosing } = await import('../src/pages/AccountClosing');
  const cancel = vi.fn();
  ui.calls['accountDeletion:cancel'] = cancel;
  await act(() => root.render(createElement(AccountClosing, { at: AT })));
  await press('Keep my account');
  expect(cancel).toHaveBeenCalledExactlyOnceWith({});
  expect(ui.retryFailed).toHaveBeenCalledBefore(cancel);
});
