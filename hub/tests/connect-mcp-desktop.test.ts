// The MCP connect pages, rendered for real with the backend, auth and router mocked: in the desktop app's browser
// page (no launch token), the request is reviewed in the app and the page waits for the answer; in the app's window,
// the answer goes back to that browser. The hosted pages are as on main. The calls themselves are in
// native-mcp-handoff.test.ts.
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getFunctionName, type FunctionReference } from 'convex/server';

// A document for React to render into, at the request's own address, as settings-deletion.test.ts makes one.
const { dom, SEARCH } = await vi.hoisted(async () => {
  const search = `?${new URLSearchParams({
    response_type: 'code',
    client_id: `atlas_client_${'a'.repeat(43)}`,
    redirect_uri: 'http://127.0.0.1:45678/callback',
    code_challenge: 'C'.repeat(43),
    code_challenge_method: 'S256',
    scope: 'read write',
    state: 'the-state',
    resource: 'http://127.0.0.1:12345/api/mcp',
  }).toString()}`;
  const { Window } = await import('happy-dom');
  const window = new Window({ url: `http://127.0.0.1:12345/connect/mcp${search}` });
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
  return { dom: window, SEARCH: search };
});

const REDIRECT = 'http://127.0.0.1:45678/callback';
const REVIEW_ID = 'a'.repeat(43);
const ISSUER = 'http://127.0.0.1:12345';

const ui = vi.hoisted(() => ({
  search: '',
  hash: '',
  handoff: undefined as
    | undefined
    | {
        inWindow: boolean;
        start: ReturnType<typeof vi.fn>;
        wait: ReturnType<typeof vi.fn>;
        pending: ReturnType<typeof vi.fn>;
        answer: ReturnType<typeof vi.fn>;
        collected: ReturnType<typeof vi.fn>;
      },
  signIn: vi.fn(),
  consent: vi.fn(),
  invalidClient: false,
}));

// Tests have no '@' alias (vitest.config.ts): the page's own components are loaded by path, the rest stand in.
vi.mock('@/lib/utils', () => import('../src/lib/utils'));
vi.mock('@/lib/errors', () => import('../src/lib/errors'));
vi.mock('@/lib/labels', () => import('../src/lib/labels'));
vi.mock('@/shell/access', () => import('../src/shell/access'));
vi.mock('@/components/ui/button', () => import('../src/components/ui/button'));
vi.mock('@/components/ui/input', () => import('../src/components/ui/input'));
vi.mock('@/components/ui/label', () => import('../src/components/ui/label'));
vi.mock('@/shell/Logo', () => ({ Logo: () => null }));
vi.mock('@/lib/back', () => ({ useGoBack: () => () => {} }));
vi.mock('@/components/SelectionBar', () => ({ SelectionDock: () => null }));
vi.mock('@/components/ConfirmDialog', () => ({ ConfirmDialog: () => null }));
vi.mock('@/lib/selection', () => ({
  manyToast: vi.fn(),
  plural: vi.fn(),
  useChecked: vi.fn(),
  useEscapeClears: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('react-router', () => ({
  useLocation: () => ({ pathname: '/connect/mcp', search: ui.search, hash: ui.hash }),
  Link: (props: { to: string; children?: unknown }) => createElement('a', { href: props.to }, props.children as never),
}));
vi.mock('@/auth', () => ({ useAuth: () => ({ signIn: ui.signIn, mcpHandoff: ui.handoff }) }));
vi.mock('convex/react', () => ({
  useMutation: () => ui.consent,
  usePaginatedQuery: () => ({ results: [], status: 'Exhausted' }),
  useQuery: (ref: FunctionReference<'query'>, args: unknown) => {
    if (args === 'skip') return undefined;
    const name = getFunctionName(ref);
    if (name === 'mcpOAuth:inspect')
      return ui.invalidClient ? null : {
        name: 'Claude Code',
        redirectUri: REDIRECT,
        host: '127.0.0.1',
        verifiedAs: 'an app on this device, such as Claude Code or Codex',
        resource: `${ISSUER}/api/mcp`,
        canWrite: true,
      };
    if (name === 'workspaces:mine') return [{ _id: 'ws1', name: 'KRNL', role: 'member' }];
    return undefined;
  },
}));

const { McpSignIn, ConnectMcp } = await import('../src/agents/ConnectMcp');

let root: Root;
let host: HTMLElement;
let assign: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  ui.search = SEARCH;
  ui.hash = '';
  dom.history.replaceState(null, '', `/connect/mcp${SEARCH}`);
  ui.handoff = {
    inWindow: false,
    start: vi.fn(async () => ({ id: 'the-id' })),
    wait: vi.fn(() => new Promise(() => {})),
    pending: vi.fn(async () => null),
    answer: vi.fn(async () => 'done'),
    collected: vi.fn(() => new Promise(() => {})),
  };
  ui.invalidClient = false;
  ui.signIn.mockReset();
  ui.consent.mockReset();
  ui.consent.mockResolvedValue({ code: 'the-code', redirectUri: REDIRECT });
  assign = vi.spyOn(dom.location, 'assign').mockImplementation(() => {});
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  root.unmount();
  host.remove();
  assign.mockRestore();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const text = () => host.textContent ?? '';
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label);
/** What the page says, once it says it: a busy machine can take more than a moment to render. */
const says = (words: string) => vi.waitFor(() => expect(text()).toContain(words), { timeout: 5000 });
async function show(component: () => unknown, ready: string) {
  root.render(createElement(component as never));
  await vi.waitFor(() => expect(button(ready)).toBeDefined(), { timeout: 5000 });
}
async function press(label: string) {
  button(label)!.click();
  await settle();
}
function openedInWindow(search: string | null = SEARCH) {
  ui.handoff!.inWindow = true;
  ui.handoff!.pending.mockResolvedValue(search === null ? null : { search });
  ui.search = '';
  ui.hash = `#review-mcp=${REVIEW_ID}`;
  dom.history.replaceState(null, '', `/connect/mcp${ui.hash}`);
}
const callback = (outcome: string) => `${REDIRECT}?${outcome}&state=the-state&iss=${encodeURIComponent(ISSUER)}`;

test('in a browser, the desktop request is reviewed in the app and the page returns to the client after', async () => {
  let answer!: (to: string | null) => void;
  ui.handoff!.wait.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  await show(McpSignIn, 'Review in KRNL OS');
  expect(text()).toContain('This request is reviewed in the KRNL OS app on this computer');
  expect(button('Sign in to review access')).toBeUndefined();
  await press('Review in KRNL OS');
  expect(ui.handoff!.start).toHaveBeenCalledExactlyOnceWith(SEARCH);
  await says('Waiting for you in KRNL OS…');
  await vi.waitFor(() => expect(ui.handoff!.wait).toHaveBeenCalledWith('the-id', expect.anything()));
  expect(assign).not.toHaveBeenCalled();
  answer(callback('code=the-code'));
  await says('Returning to your MCP client…');
  expect(assign).toHaveBeenCalledExactlyOnceWith(callback('code=the-code'));
  expect(ui.signIn).not.toHaveBeenCalled();
  for (const word of ['OAuth', 'token', 'hand-off', 'handoff']) expect(text()).not.toContain(word);
});

test('in a browser, an answer that has gone or goes anywhere else ends the request', async () => {
  for (const to of [
    null,
    'http://127.0.0.1:45679/callback?code=x',
    'http://127.0.0.1:45678/other?code=x',
    'http://user@127.0.0.1:45678/callback?code=x',
    'http://127.0.0.1:45678/callback?code=x#fragment',
    'not a url',
  ]) {
    ui.handoff!.wait.mockResolvedValueOnce(to);
    await show(McpSignIn, 'Review in KRNL OS');
    await press('Review in KRNL OS');
    await says('This request has ended');
    expect(text()).toContain('Start the connection again from your MCP client.');
    root.unmount();
    root = createRoot(host);
  }
  expect(assign).not.toHaveBeenCalled();
});

test('in a browser, a core with no window says so and the person can try again', async () => {
  const message = 'Open this request in the KRNL OS app. This copy of KRNL OS has no window to show it in.';
  ui.handoff!.start.mockResolvedValueOnce({ message });
  await show(McpSignIn, 'Review in KRNL OS');
  await press('Review in KRNL OS');
  await says(message);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
  expect(ui.handoff!.wait).not.toHaveBeenCalled();
  await press('Review in KRNL OS');
  await says('Waiting for you in KRNL OS…');
});

test('in a browser, a core that stops answering offers to start again', async () => {
  ui.handoff!.wait.mockResolvedValueOnce({ state: 'unavailable' });
  await show(McpSignIn, 'Review in KRNL OS');
  await press('Review in KRNL OS');
  await says('KRNL OS is not answering');
  await press('Start again');
  await says('Waiting for you in KRNL OS…');
  expect(ui.handoff!.start).toHaveBeenCalledTimes(2);
  expect(assign).not.toHaveBeenCalled();
});

test('the hosted sign-in page is unchanged', async () => {
  ui.handoff = undefined;
  await show(McpSignIn, 'Sign in to review access');
  await press('Sign in to review access');
  expect(ui.signIn).toHaveBeenCalledTimes(1);
  expect(text()).not.toContain('KRNL OS app');
  ui.search = '?client_id=nope';
  root.render(createElement(McpSignIn));
  await says('This connection request is invalid');
});

test('in the app, approving a request a browser handed over sends the answer back to it', async () => {
  let collect!: (connected: boolean) => void;
  ui.handoff!.collected.mockImplementation(() => new Promise((resolve) => (collect = resolve)));
  openedInWindow();
  await show(ConnectMcp, 'Allow read access');
  expect(ui.handoff!.pending).toHaveBeenCalledWith(REVIEW_ID, expect.any(AbortSignal));
  await press('Allow read access');
  await says('You can go back to 127.0.0.1.');
  expect(ui.consent).not.toHaveBeenCalled();
  expect(ui.handoff!.answer).toHaveBeenCalledExactlyOnceWith(REVIEW_ID, {
    decision: 'approve',
    selection: { workspaceId: 'ws1', scope: 'read' },
  });
  expect(assign).not.toHaveBeenCalled();
  expect(host.querySelector('h1')?.textContent).toBe('Approved');
  await vi.waitFor(() => expect(ui.handoff!.collected).toHaveBeenCalledWith(REVIEW_ID, expect.any(AbortSignal)));
  collect(true);
  await says('Connected');
  expect([...host.querySelectorAll('a[href="/"]')].map((a) => a.textContent)).toContain('Back to KRNL OS');
});

test('in the app, cancelling a request a browser handed over tells that browser no', async () => {
  openedInWindow();
  await show(ConnectMcp, 'Cancel');
  await press('Cancel');
  await says('You can go back to 127.0.0.1.');
  expect(host.querySelector('h1')?.textContent).toBe('Not connected');
  expect(ui.consent).not.toHaveBeenCalled();
  expect(ui.handoff!.answer).toHaveBeenCalledExactlyOnceWith(REVIEW_ID, { decision: 'deny' });
  expect(assign).not.toHaveBeenCalled();
});

test('in the app, the person can discard a request whose registration became invalid', async () => {
  openedInWindow();
  ui.invalidClient = true;
  await show(ConnectMcp, 'Discard this request');
  await says('This connection request is invalid');
  await press('Discard this request');
  await says('This request has ended');
  expect(ui.handoff!.answer).toHaveBeenCalledExactlyOnceWith(REVIEW_ID, { decision: 'discard' });
  expect(assign).not.toHaveBeenCalled();
});

test('in the app, a request that ended before the answer says so', async () => {
  openedInWindow();
  ui.handoff!.answer.mockResolvedValue('gone');
  await show(ConnectMcp, 'Allow read access');
  await press('Allow read access');
  await says('This request has ended');
  expect(button('Allow read access')).toBeUndefined();
  expect(ui.consent).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
});

test('a directly opened request in a signed-in browser and a hosted request return to the client', async () => {
  await show(ConnectMcp, 'Allow read access');
  await press('Allow read access');
  await vi.waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(callback('code=the-code')));
  expect(ui.handoff!.answer).not.toHaveBeenCalled();
  ui.handoff = undefined;
  root.unmount();
  root = createRoot(host);
  await show(ConnectMcp, 'Cancel');
  await press('Cancel');
  expect(assign).toHaveBeenLastCalledWith(callback('error=access_denied'));
});


test('an expired or unmatched review never falls back to direct consent', async () => {
  openedInWindow(null);
  root.render(createElement(ConnectMcp));
  await says('This request has ended');
  expect(button('Allow read access')).toBeUndefined();
  expect(ui.handoff!.answer).not.toHaveBeenCalled();
  expect(ui.consent).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
});

test('a query pasted into the app sends the person to the browser flow', async () => {
  ui.handoff!.inWindow = true;
  root.render(createElement(ConnectMcp));
  await says('choose Review in KRNL OS in your browser');
  expect(button('Allow read access')).toBeUndefined();
  expect(ui.handoff!.pending).not.toHaveBeenCalled();
  expect(ui.consent).not.toHaveBeenCalled();
});

test('a stale browser wait never navigates after the connect page is left', async () => {
  let answer!: (to: string | null) => void;
  ui.handoff!.wait.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  await show(McpSignIn, 'Review in KRNL OS');
  await press('Review in KRNL OS');
  await vi.waitFor(() => expect(ui.handoff!.wait).toHaveBeenCalledTimes(1));
  root.unmount();
  root = createRoot(host);
  answer(callback('code=the-code'));
  await settle();
  expect(assign).not.toHaveBeenCalled();
});
