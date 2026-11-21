// Exercises the desktop auth module itself. The dialogs that use it are in settings-deletion.test.ts; the OS prompt
// itself needs a native OS session.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const TOKEN = 'synthetic-launch-token';
const FALLBACK = 'System authentication did not complete. Try again.';
let stored: Map<string, string>;
let storage: { getItem: ReturnType<typeof vi.fn>; setItem: ReturnType<typeof vi.fn> };
let fetcher: ReturnType<typeof vi.fn<typeof fetch>>;
let browser: {
  __KRNL_LOCAL__?: { token: string; email?: string };
  location: { hash: string; pathname: string; search: string; assign: ReturnType<typeof vi.fn> };
};
let replace: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetModules();
  stored = new Map();
  storage = {
    getItem: vi.fn((key: string) => stored.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => stored.set(key, value)),
  };
  browser = {
    __KRNL_LOCAL__: { token: TOKEN },
    location: { hash: '', pathname: '/settings', search: '?section=account', assign: vi.fn() },
  };
  replace = vi.fn();
  fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal('window', browser);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('localStorage', { getItem: vi.fn(), setItem: vi.fn() });
  vi.stubGlobal('history', { state: null, replaceState: replace });
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const desktop = async () => (await import('../desktop/authkit')).useAuth();

test('only an explicit call posts the launch bearer, empty body and abort signal to the native origin', async () => {
  const auth = await desktop();
  const again = await desktop();
  expect(auth.reauthenticate).toBe(again.reauthenticate);
  expect(fetcher).not.toHaveBeenCalled();
  const controller = new AbortController();
  await expect(auth.reauthenticate(controller.signal)).resolves.toBeUndefined();
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/native/reauthenticate', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: '{}',
    cache: 'no-store',
    credentials: 'omit',
    mode: 'same-origin',
    redirect: 'error',
    signal: controller.signal,
  });
  expect(await auth.getAccessToken()).toBe(TOKEN);
  expect(storage.setItem).not.toHaveBeenCalled();
  expect(localStorage.setItem).not.toHaveBeenCalled();
  expect(browser.location.assign).not.toHaveBeenCalled();
});

test('preserves hash bootstrap and removal, without storing a successful response or proof', async () => {
  delete browser.__KRNL_LOCAL__;
  browser.location.hash = `#krnl=${TOKEN}&tab=account`;
  fetcher.mockResolvedValueOnce(Response.json({ ok: true, proof: 'must-stay-out-of-storage', at: 123 }));
  const auth = await desktop();
  expect(replace).toHaveBeenCalledExactlyOnceWith(null, '', '/settings?section=account#tab=account');
  expect(stored).toEqual(new Map([['krnl.local', TOKEN]]));
  storage.setItem.mockClear();
  await expect(auth.reauthenticate()).resolves.toBeUndefined();
  expect(storage.setItem).not.toHaveBeenCalled();
  expect(localStorage.setItem).not.toHaveBeenCalled();
  expect(JSON.parse(fetcher.mock.calls[0][1]!.body as string)).toEqual({});
  expect(new Headers(fetcher.mock.calls[0][1]!.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
});

test('uses the existing session bootstrap token without adding authentication state', async () => {
  delete browser.__KRNL_LOCAL__;
  stored.set('krnl.local', TOKEN);
  const auth = await desktop();
  await auth.reauthenticate();
  expect(new Headers(fetcher.mock.calls[0][1]!.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
  expect(stored).toEqual(new Map([['krnl.local', TOKEN]]));
});

// Every refusal krnl-api's native route gives (native_auth.rs, pinned by its tests), in its own words.
test.each([
  [400, 'bad_request', 'Send only an empty JSON object.'],
  [403, 'reauth', 'Open a valid local native profile before OS authentication.'],
  [503, 'unavailable', 'OS authentication is unavailable on this platform.'],
  [403, 'reauth', 'OS authentication did not complete. Try again.'],
  [408, 'reauth', 'OS authentication timed out. Try again.'],
  [403, 'reauth', 'The native profile changed. Authenticate again.'],
  [401, 'unauthenticated', "Authenticate with this app's launch token."],
  [403, 'forbidden', "Use this native profile's own window."],
  [409, 'busy', 'OS authentication is already in progress.'],
])('keeps a safe native refusal (%s, %s) and makes no hosted request', async (status, code, message) => {
  fetcher.mockResolvedValueOnce(Response.json({ error: { code, message } }, { status }));
  await expect((await desktop()).reauthenticate()).rejects.toThrow(message);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(storage.setItem).not.toHaveBeenCalled();
  expect(browser.location.assign).not.toHaveBeenCalled();
});

test.each([
  ['linux_policy_missing', 'The KRNL OS polkit policy is missing.'],
  ['linux_auth_session_unavailable', 'System authentication is unavailable in this Linux session.'],
])('preserves the actionable Linux refusal %s for Settings', async (code, message) => {
  fetcher.mockResolvedValueOnce(Response.json({ error: { code, message } }, { status: 503 }));
  await expect((await desktop()).reauthenticate()).rejects.toMatchObject({ data: { code, message } });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(browser.location.assign).not.toHaveBeenCalled();
});

test.each([
  { ok: false },
  { ok: 'true' },
  {},
  null,
  ['ok', true],
  { error: 'reauth' },
  { error: { code: 'reauth', message: 42 } },
  { error: { code: 'unknown', message: 'OS authentication is unavailable on this platform.' } },
])('requires literal success and refuses unexpected payload %j safely', async (result) => {
  fetcher.mockResolvedValueOnce(Response.json(result));
  await expect((await desktop()).reauthenticate()).rejects.toThrow(FALLBACK);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('never accepts ok:true from an HTTP failure', async () => {
  fetcher.mockResolvedValueOnce(Response.json({ ok: true }, { status: 401 }));
  await expect((await desktop()).reauthenticate()).rejects.toThrow(FALLBACK);
});

test('does not expose malformed HTML or fetch errors, retry, redirect or log credentials', async () => {
  const log = vi.spyOn(console, 'log');
  const warn = vi.spyOn(console, 'warn');
  const error = vi.spyOn(console, 'error');
  const auth = await desktop();
  fetcher.mockResolvedValueOnce(new Response(`<html>${TOKEN}</html>`));
  await expect(auth.reauthenticate()).rejects.toThrow(FALLBACK);
  fetcher.mockRejectedValueOnce(new Error(`offline ${TOKEN}`));
  await expect(auth.reauthenticate()).rejects.toThrow(FALLBACK);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(browser.location.assign).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});

test('refuses a pre-cancelled request without opening a prompt', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect((await desktop()).reauthenticate(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetcher).not.toHaveBeenCalled();
});

test('passes cancellation to the pending fetch and does not fall back to hosted auth', async () => {
  const controller = new AbortController();
  fetcher.mockImplementationOnce(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
          once: true,
        });
      }),
  );
  const pending = (await desktop()).reauthenticate(controller.signal);
  const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  await rejected;
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(browser.location.assign).not.toHaveBeenCalled();
});

test('rejects a late success if the caller cancelled while the fetch was pending', async () => {
  const controller = new AbortController();
  let finish!: (response: Response) => void;
  fetcher.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = (await desktop()).reauthenticate(controller.signal);
  const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  finish(Response.json({ ok: true }));
  await rejected;
  expect(storage.setItem).not.toHaveBeenCalled();
});

test('a missing launch token refuses locally, without cookies, hosted auth or navigation', async () => {
  delete browser.__KRNL_LOCAL__;
  const auth = await desktop();
  await expect(auth.reauthenticate()).rejects.toThrow('Open this local profile in the native app');
  expect(fetcher).not.toHaveBeenCalled();
  expect(browser.location.assign).not.toHaveBeenCalled();
  expect(await auth.getAccessToken()).toBeNull();
});
