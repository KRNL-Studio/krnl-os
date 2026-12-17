// @vitest-environment happy-dom
// The dev mode approval in the desktop app (F08, docs/devmode.md): the popup in a browser that is never signed in
// hands the request to the app's window, the window approves or cancels it, and the popup gives the frame its token.
// The core's side is krnl-api mcp_handoff/devmode.rs and its tests; here the fetches are the core's answers.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const SITE = 'k17abcdefghijklmnop';
const APP = 'http://localhost:5173';
const REVIEW = 'R'.repeat(43);
const ID = 'B'.repeat(43);

const auth = vi.hoisted(() => ({ mcpHandoff: undefined as object | undefined, signIn: vi.fn() }));
vi.mock('../src/auth', () => ({ useAuth: () => auth }));
const connect = vi.fn(async (_: unknown) => 'krnl_dev_from_popup');
vi.mock('../src/backend/react', () => ({
  useMutation: () => connect,
  useQuery: (ref: FunctionReference<'query'>) =>
    getFunctionName(ref) === 'devmode:connectInfo'
      ? { siteId: SITE, site: 'Stories', project: 'Website', origin: APP, allowed: true, member: 'Maya Chen' }
      : undefined,
}));

const { startHandoff, waitForHandoff, pendingHandoff, answerHandoff } = await import('../src/devmode/handoff');
const { ConnectDevmode, DevmodeSignIn } = await import('../src/devmode/ConnectDevmode');
const { TAG } = await import('../src/devmode/embed/protocol');

type Call = { url: string; init: RequestInit };
let calls: Call[];
let answers: { status: number; body: unknown }[];
const json = (status: number, body: unknown) => ({ status, body });

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  calls = [];
  answers = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const next = answers.shift() ?? json(404, null);
      const body = next.body === null ? '<html>' : JSON.stringify(next.body);
      return new Response(body, { status: next.status });
    }),
  );
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  auth.mcpHandoff = undefined;
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
  Reflect.deleteProperty(window, 'opener');
  Reflect.deleteProperty(window, 'close');
});

/** The desktop app's own window, which carries the launch token. */
const inWindow = () =>
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'launch' }, configurable: true });
const header = (c: Call, name: string) => new Headers(c.init.headers).get(name);

describe('the client', () => {
  test('the popup asks the core, from its own origin, without credentials or a token', async () => {
    answers.push(json(200, { ok: true, id: ID }));
    expect(await startHandoff({ site: SITE, origin: APP })).toEqual({ id: ID });
    const [call] = calls;
    expect(call.url).toBe('/api/native/devmode-handoff');
    expect(call.init).toMatchObject({ method: 'POST', credentials: 'omit', mode: 'same-origin', cache: 'no-store' });
    expect(JSON.parse(call.init.body as string)).toEqual({ site: SITE, origin: APP });
    expect(header(call, 'authorization')).toBeNull();
  });

  test('a core with no window, or a server with no such route, sends the popup to sign in', async () => {
    answers.push(json(503, { error: { code: 'no_window', message: 'x' } }), json(404, null));
    expect(await startHandoff({ site: SITE, origin: APP })).toBe('no-window');
    expect(await startHandoff({ site: SITE, origin: APP })).toBe('no-window');
  });

  test('each refusal says what it is, so the popup offers the right way on', async () => {
    const start = () => startHandoff({ site: SITE, origin: APP });
    answers.push(
      json(503, { error: { code: 'unavailable', message: 'Open KRNL OS, then press Connect on the site again.' } }),
    );
    expect(await start()).toEqual({
      refused: 'unavailable',
      message: 'Open KRNL OS, then press Connect on the site again.',
    });
    answers.push(
      json(409, { error: { code: 'busy', message: 'Finish the dev mode request already open in KRNL OS first.' } }),
    );
    expect(await start()).toEqual({
      refused: 'busy',
      message: 'Finish the dev mode request already open in KRNL OS first.',
    });
    answers.push(json(400, { error: { code: 'bad_request', message: 'This request is not valid.' } }));
    expect(await start()).toMatchObject({ refused: 'invalid' });
    // A proxy's error page is not a core without a window: the desktop popup must not offer a sign-in that cannot work.
    answers.push(json(502, null));
    expect(await start()).toMatchObject({ refused: 'unavailable' });
  });

  test('the popup polls with its capability until the answer, and gets the token once', async () => {
    vi.useFakeTimers();
    answers.push(json(200, { state: 'waiting' }), json(200, { state: 'done', token: 'krnl_dev_x' }));
    const waiting = waitForHandoff(ID, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await waiting).toEqual({ token: 'krnl_dev_x' });
    expect(calls.map((c) => [c.url, header(c, 'x-krnl-devmode-poll')])).toEqual([
      ['/api/native/devmode-handoff/poll', ID],
      ['/api/native/devmode-handoff/poll', ID],
    ]);
  });

  test('a cancel in the window, an ended request and a silent core each stop the wait', async () => {
    vi.useFakeTimers();
    answers.push(json(200, { state: 'denied' }));
    const denied = waitForHandoff(ID, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await denied).toBe('denied');
    answers.push(json(404, { state: 'gone' }));
    const gone = waitForHandoff(ID, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await gone).toBe('gone');
    answers.push(json(500, null), json(500, null), json(500, null));
    const silent = waitForHandoff(ID, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await silent).toBe('unavailable');
  });

  test('only the window, with its launch token, reads or answers a request', async () => {
    expect(await pendingHandoff(REVIEW, new AbortController().signal)).toBeNull();
    expect(await answerHandoff(REVIEW, 'approve')).toEqual({ message: expect.any(String) });
    expect(calls).toEqual([]);
    inWindow();
    answers.push(json(200, { review: REVIEW, site: SITE, origin: APP }), json(200, { ok: true }));
    expect(await pendingHandoff(REVIEW, new AbortController().signal)).toEqual({ site: SITE, origin: APP });
    expect(await answerHandoff(REVIEW, 'approve')).toBe('done');
    expect(calls.map((c) => [c.url, header(c, 'authorization')])).toEqual([
      ['/api/native/devmode-handoff', 'Bearer launch'],
      [`/api/native/devmode-handoff/${REVIEW}/done`, 'Bearer launch'],
    ]);
    expect(JSON.parse(calls[1].init.body as string)).toEqual({ decision: 'approve' });
  });
});

async function render(node: ReturnType<typeof h>, path: string) {
  await act(() =>
    root.render(h(MemoryRouter, { initialEntries: [path] }, h(Routes, null, h(Route, { path: '*', element: node })))),
  );
}

/** Wait until the page shows `text`, as its fetches settle. */
const shows = (text: string) => vi.waitFor(() => expect(host.textContent).toContain(text));

const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
const click = (name: string) => act(async () => button(name)!.click());

describe("the app's window", () => {
  test('shows the request the browser handed over, and Connect approves it in the core', async () => {
    inWindow();
    answers.push(json(200, { review: REVIEW, site: SITE, origin: APP }));
    await render(h(ConnectDevmode), `/connect/devmode#review-devmode=${REVIEW}`);
    await shows('Connect dev mode on Stories?');
    answers.push(json(200, { ok: true }));
    await click('Connect');
    await shows('Approved');
    expect(calls.at(-1)?.url).toBe(`/api/native/devmode-handoff/${REVIEW}/done`);
    expect(JSON.parse(calls.at(-1)!.init.body as string)).toEqual({ decision: 'approve' });
    // The core makes the token; the window never does, and never sees it.
    expect(connect).not.toHaveBeenCalled();
    expect(host.textContent).toContain(`Your browser connects dev mode on ${APP} by itself`);
  });

  test('Cancel tells the browser and goes back to the app', async () => {
    inWindow();
    answers.push(json(200, { review: REVIEW, site: SITE, origin: APP }), json(200, { ok: true }));
    await render(h(ConnectDevmode), `/connect/devmode#review-devmode=${REVIEW}`);
    await shows('Connect dev mode on Stories?');
    await click('Cancel');
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(JSON.parse(calls[1].init.body as string)).toEqual({ decision: 'deny' });
  });

  test('an ended request says so, with a way back rather than closing the window', async () => {
    inWindow();
    answers.push(json(200, null));
    await render(h(ConnectDevmode), `/connect/devmode#review-devmode=${REVIEW}`);
    await shows('This request has ended');
    expect(button('Go to KRNL OS')).toBeDefined();
    expect(button('Close')).toBeUndefined();
  });

  test('a browser page with the same fragment is not a review: it has no launch token', async () => {
    await render(h(ConnectDevmode), `/connect/devmode#review-devmode=${REVIEW}`);
    expect(calls).toEqual([]);
    expect(host.textContent).toContain('This request is not valid');
  });
});

describe('the popup in a browser', () => {
  const search = `?site=${SITE}&origin=${encodeURIComponent(APP)}`;
  const frame = () => {
    const postMessage = vi.fn();
    const opener = { location: { origin: window.location.origin, pathname: '/api/devmode/frame' }, postMessage };
    Object.defineProperty(window, 'opener', { value: opener, configurable: true });
    return postMessage;
  };
  /** Let the popup's start settle under fake timers. */
  const flush = () => act(() => vi.advanceTimersByTimeAsync(0));

  test("on a desktop app's core it waits for the window, then gives the frame its token", async () => {
    vi.useFakeTimers();
    auth.mcpHandoff = {};
    const postMessage = frame();
    const close = vi.fn();
    Object.defineProperty(window, 'close', { value: close, configurable: true });
    answers.push(json(200, { ok: true, id: ID }), json(200, { state: 'waiting' }));
    await render(h(DevmodeSignIn), `/connect/devmode${search}`);
    await flush();
    expect(host.textContent).toContain('Waiting for you in KRNL OS');
    expect(host.textContent).not.toContain('Sign in');
    answers.push(json(200, { state: 'done', token: 'krnl_dev_handed' }));
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(postMessage).toHaveBeenCalledWith(
      { [TAG]: 'token', site: SITE, origin: APP, token: 'krnl_dev_handed' },
      window.location.origin,
    );
    expect(host.textContent).toContain('Connected');
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(close).toHaveBeenCalled();
  });

  test('a cancel in the window ends the wait with no token', async () => {
    vi.useFakeTimers();
    auth.mcpHandoff = {};
    const postMessage = frame();
    answers.push(json(200, { ok: true, id: ID }), json(200, { state: 'denied' }));
    await render(h(DevmodeSignIn), `/connect/devmode${search}`);
    await flush();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(host.textContent).toContain('You cancelled in KRNL OS');
    expect(postMessage).not.toHaveBeenCalled();
  });

  test('after the core stops answering, Try again asks about the same request rather than starting another', async () => {
    vi.useFakeTimers();
    auth.mcpHandoff = {};
    frame();
    answers.push(json(200, { ok: true, id: ID }), json(500, null), json(500, null), json(500, null));
    await render(h(DevmodeSignIn), `/connect/devmode${search}`);
    await flush();
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(host.textContent).toContain('KRNL OS is not answering');
    answers.push(json(200, { state: 'waiting' }));
    await click('Try again');
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(host.textContent).toContain('Waiting for you in KRNL OS');
    expect(calls.filter((c) => c.init.method === 'POST')).toHaveLength(1);
    expect(header(calls.at(-1)!, 'x-krnl-devmode-poll')).toBe(ID);
  });

  test('another request already open in the window is named, not retried', async () => {
    auth.mcpHandoff = {};
    frame();
    answers.push(
      json(409, { error: { code: 'busy', message: 'Finish the dev mode request already open in KRNL OS first.' } }),
    );
    await render(h(DevmodeSignIn), `/connect/devmode${search}`);
    await shows('Another request is open in KRNL OS');
    expect(button('Try again')).toBeUndefined();
  });

  test('a page the dev mode frame did not open starts nothing in the window', async () => {
    auth.mcpHandoff = {};
    await render(h(DevmodeSignIn), `/connect/devmode${search}`);
    expect(host.textContent).toContain('Go back to the site');
    expect(calls).toEqual([]);
  });

  test('a server core with no window signs in as before', async () => {
    auth.mcpHandoff = {};
    frame();
    answers.push(json(503, { error: { code: 'no_window', message: 'x' } }), json(200, { devmodeHandoff: 'sign-in' }));
    await render(h(DevmodeSignIn), `/connect/devmode${search}`);
    await vi.waitFor(() => expect(button('Sign in')).toBeDefined());
    expect(calls.map((c) => c.url)).toEqual(['/api/native/devmode-handoff', '/api/config']);
  });

  test('a stalled config request falls back to sign-in after five seconds', async () => {
    vi.useFakeTimers();
    auth.mcpHandoff = {};
    frame();
    const abort = vi.fn();
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockImplementationOnce((url, init) => new Promise((_, reject) => {
        expect(url).toBe('/api/config');
        init?.signal?.addEventListener('abort', () => {
          abort();
          reject(new Error('Timed out'));
        });
      }));
    await render(h(DevmodeSignIn), `/connect/devmode${search}`);
    await flush();
    await act(() => vi.advanceTimersByTimeAsync(4_999));
    expect(button('Sign in')).toBeUndefined();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(abort).toHaveBeenCalledOnce();
    expect(button('Sign in')).toBeDefined();
  });

  // F22: on krnl-serve started by hand there is no window, and a browser cannot sign in to a core for one person.
  // The popup sent people to a sign-in that could not work; it now says to open the app.
  test('a core for one person with no window says to open the app, not to sign in', async () => {
    auth.mcpHandoff = {};
    frame();
    answers.push(json(503, { error: { code: 'no_window', message: 'x' } }), json(200, { devmodeHandoff: 'app' }));
    await render(h(DevmodeSignIn), `/connect/devmode${search}`);
    await vi.waitFor(() => expect(host.textContent).toContain('Open the KRNL OS app'));
    expect(host.textContent).toContain('Open the KRNL OS app on this computer, then press Connect again.');
    expect(button('Sign in')).toBeUndefined();
    expect(button('Close')).toBeDefined();
  });

  test('a KRNL OS whose config names no way is taken to sign in, as before the flag', async () => {
    const { handoffModeOf } = await import('../src/devmode/handoffMode');
    expect(handoffModeOf({ devmodeHandoff: 'app' })).toBe('app');
    expect(handoffModeOf({ devmodeHandoff: 'window' })).toBe('window');
    expect(handoffModeOf({ realtime: {} })).toBe('sign-in');
    expect(handoffModeOf({ devmodeHandoff: 'elsewhere' })).toBe('sign-in');
    expect(handoffModeOf(null)).toBe('sign-in');
  });

  test('the hosted web app never asks for a hand-off', async () => {
    await render(h(DevmodeSignIn), `/connect/devmode${search}`);
    expect(calls).toEqual([]);
    expect(button('Sign in')).toBeDefined();
  });
});
