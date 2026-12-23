// The MCP connect pages, rendered for real with the backend, auth and router mocked: in the desktop app's browser
// page (no launch token), the request is reviewed in the app and the page waits for the answer; in the app's window,
// the answer goes back to that browser. The hosted pages are as on main. The calls themselves are in
// native-mcp-handoff.test.ts.
import { act, createElement } from 'react';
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
  client: {} as { redirectUri?: string; host?: string; name?: string; verifiedAs?: string; everywhere?: boolean },
  workspaces: [] as { _id: string; name: string; role: string }[],
}));

// Mock the modules the app's tsconfig resolves to from src/.
vi.mock('../src/shell/Logo', () => ({ Logo: () => null }));
vi.mock('../src/lib/back', () => ({ useGoBack: () => () => {} }));
vi.mock('../src/components/SelectionBar', () => ({ SelectionDock: () => null }));
vi.mock('../src/components/ConfirmDialog', () => ({ ConfirmDialog: () => null }));
vi.mock('../src/lib/selection', () => ({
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
vi.mock('../src/auth/index', () => ({ useAuth: () => ({ signIn: ui.signIn, mcpHandoff: ui.handoff }) }));
vi.mock('../src/backend/react', () => ({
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
        ...ui.client,
      };
    if (name === 'workspaces:mine') return ui.workspaces;
    if (name === 'mcpOAuth:existingAgent') return null;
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
  ui.client = {};
  ui.workspaces = [{ _id: 'ws1', name: 'KRNL', role: 'member' }];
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

const text = () => host.textContent ?? '';
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label);
/** What the page says, once it says it: a busy machine can take more than a moment to render. */
const says = (words: string) => vi.waitFor(() => expect(text()).toContain(words), { timeout: 5000 });
async function show(component: () => unknown, ready: string) {
  root.render(createElement(component as never));
  await vi.waitFor(() => expect(button(ready)).toBeDefined(), { timeout: 5000 });
}
function press(label: string) {
  button(label)!.click();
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
  press('Review in KRNL OS');
  await says('Waiting for you in KRNL OS…');
  expect(ui.handoff!.start).toHaveBeenCalledExactlyOnceWith(SEARCH);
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
    press('Review in KRNL OS');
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
  press('Review in KRNL OS');
  await says(message);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
  expect(ui.handoff!.wait).not.toHaveBeenCalled();
  press('Review in KRNL OS');
  await says('Waiting for you in KRNL OS…');
});

test('in a browser, a core that stops answering offers to start again', async () => {
  ui.handoff!.wait.mockResolvedValueOnce({ state: 'unavailable' });
  await show(McpSignIn, 'Review in KRNL OS');
  press('Review in KRNL OS');
  await says('KRNL OS is not answering');
  press('Start again');
  await says('Waiting for you in KRNL OS…');
  expect(ui.handoff!.start).toHaveBeenCalledTimes(2);
  expect(assign).not.toHaveBeenCalled();
});

const CURSOR = 'cursor://anysphere.cursor-mcp/oauth/callback';
const link = (label: string) =>
  [...host.querySelectorAll('a')].find((a) => a.textContent === label)?.getAttribute('href');

test('an app with an address of its own is named, and the page says what to do once it has gone there', async () => {
  ui.handoff = undefined;
  ui.search = SEARCH.replace(encodeURIComponent(REDIRECT), encodeURIComponent(CURSOR));
  dom.history.replaceState(null, '', `/connect/mcp${ui.search}`);
  ui.client = { redirectUri: CURSOR, host: 'anysphere.cursor-mcp', name: 'Cursor', verifiedAs: 'Cursor' };
  ui.consent.mockResolvedValue({ code: 'the-code', redirectUri: CURSOR });
  await show(ConnectMcp, 'Allow read access');
  expect(host.querySelector('h1')?.textContent).toBe('Give Cursor access to KRNL?');
  expect(text()).toContain('The answer goes back to Cursor, an app on this computer. It calls itself “Cursor”.');
  press('Allow read access');
  await says('You can go back to Cursor.');
  const to = `${CURSOR}?code=the-code&state=the-state&iss=${encodeURIComponent(ISSUER)}`;
  expect(assign).toHaveBeenCalledExactlyOnceWith(to);
  // The browser may ask first and be told no, so the way back stays on the page.
  expect(link('Open Cursor')).toBe(to);
});

test('an app that answers on this computer is not taken for a site, and says its own name', async () => {
  ui.handoff = undefined;
  await show(ConnectMcp, 'Allow read access');
  expect(host.querySelector('h1')?.textContent).toBe('Give an app on this computer access to KRNL?');
  expect(text()).toContain('The answer goes back to an app on this computer. It calls itself “Claude Code”.');
  press('Allow read access');
  await vi.waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(callback('code=the-code')));
  expect(text()).not.toContain('You can go back');
});

test('in a browser, the answer from the desktop app opens an app by its own address and no other', async () => {
  ui.search = SEARCH.replace(encodeURIComponent(REDIRECT), encodeURIComponent(CURSOR));
  const wrong = 'cursor://anysphere.cursor-deeplink/oauth/callback?code=the-code';
  ui.handoff!.wait.mockResolvedValueOnce(wrong);
  await show(McpSignIn, 'Review in KRNL OS');
  press('Review in KRNL OS');
  await says('This request has ended');
  expect(assign).not.toHaveBeenCalled();
  root.render(null);
  await vi.waitFor(() => expect(text()).toBe(''));
  ui.handoff!.wait.mockResolvedValueOnce(`${CURSOR}?code=the-code`);
  await show(McpSignIn, 'Review in KRNL OS');
  press('Review in KRNL OS');
  await says('Returning to your MCP client…');
  expect(assign).toHaveBeenCalledExactlyOnceWith(`${CURSOR}?code=the-code`);
  expect(link('Open the app')).toBe(`${CURSOR}?code=the-code`);
});

test('the hosted sign-in page is unchanged', async () => {
  ui.handoff = undefined;
  await show(McpSignIn, 'Sign in to review access');
  await act(async () => press('Sign in to review access'));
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
  press('Allow read access');
  await says('You can go back to the app that asked.');
  expect(ui.consent).not.toHaveBeenCalled();
  expect(ui.handoff!.answer).toHaveBeenCalledExactlyOnceWith(REVIEW_ID, {
    decision: 'approve',
    selection: { workspaceId: 'ws1', scope: 'read' },
  });
  expect(assign).not.toHaveBeenCalled();
  expect(host.querySelector('h1')?.textContent).toBe('Approved.');
  await vi.waitFor(() => expect(ui.handoff!.collected).toHaveBeenCalledWith(REVIEW_ID, expect.any(AbortSignal)));
  collect(true);
  await says('Connected');
  expect([...host.querySelectorAll('a[href="/"]')].map((a) => a.textContent)).toContain('Back to KRNL OS');
});

test('connecting an app as the person is for all their spaces, which it names', async () => {
  ui.client = { everywhere: true };
  ui.workspaces = [
    { _id: 'ws1', name: 'KRNL', role: 'member' },
    { _id: 'ws2', name: 'Studio', role: 'owner' },
  ];
  openedInWindow();
  await show(ConnectMcp, 'Allow read access');
  expect(host.querySelector('h1')?.textContent).toBe('Give an app on this computer access to all your spaces?');
  expect(text()).toContain('It can work in KRNL and Studio. It can also work in spaces you join later.');
  expect(host.querySelector('#mcp-workspace')).toBeNull();
  press('Allow read access');
  await vi.waitFor(() =>
    expect(ui.handoff!.answer).toHaveBeenCalledExactlyOnceWith(REVIEW_ID, {
      decision: 'approve',
      selection: { workspaceId: 'ws1', scope: 'read', everywhere: true },
    }),
  );
});

test('an agent is a member of one workspace, so it is asked for, and only one the person runs is offered', async () => {
  ui.client = { everywhere: true };
  ui.workspaces = [
    { _id: 'ws1', name: 'KRNL', role: 'member' },
    { _id: 'ws2', name: 'Studio', role: 'owner' },
  ];
  openedInWindow();
  await show(ConnectMcp, 'Allow read access');
  await act(async () => host.querySelectorAll<HTMLElement>('[role=radio]')[1].click());
  expect(host.querySelector('h1')?.textContent).toBe('Give an app on this computer access to Studio?');
  expect(host.querySelector('#mcp-workspace')?.textContent).toContain('Studio');
  press('Allow as Claude Code');
  await vi.waitFor(() => expect(ui.handoff!.answer).toHaveBeenCalledTimes(1));
  const { selection } = ui.handoff!.answer.mock.calls[0][1];
  expect(selection).toMatchObject({ workspaceId: 'ws2', as: 'agent', agentName: 'Claude Code' });
  expect(selection).not.toHaveProperty('everywhere');
});

test('in the app, cancelling a request a browser handed over tells that browser no', async () => {
  openedInWindow();
  await show(ConnectMcp, 'Deny');
  press('Deny');
  await says('You can go back to the app that asked.');
  expect(host.querySelector('h1')?.textContent).toBe('Not connected.');
  expect(ui.consent).not.toHaveBeenCalled();
  expect(ui.handoff!.answer).toHaveBeenCalledExactlyOnceWith(REVIEW_ID, { decision: 'deny' });
  expect(assign).not.toHaveBeenCalled();
});

test('in the app, the person can discard a request whose registration became invalid', async () => {
  openedInWindow();
  ui.invalidClient = true;
  await show(ConnectMcp, 'Discard this request');
  await says('This connection request is invalid');
  press('Discard this request');
  await says('This request has ended');
  expect(ui.handoff!.answer).toHaveBeenCalledExactlyOnceWith(REVIEW_ID, { decision: 'discard' });
  expect(assign).not.toHaveBeenCalled();
});

test('in the app, a request that ended before the answer says so', async () => {
  openedInWindow();
  ui.handoff!.answer.mockResolvedValue('gone');
  await show(ConnectMcp, 'Allow read access');
  press('Allow read access');
  await says('This request has ended');
  expect(button('Allow read access')).toBeUndefined();
  expect(ui.consent).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
});

test('a directly opened request in a signed-in browser and a hosted request return to the client', async () => {
  await show(ConnectMcp, 'Allow read access');
  press('Allow read access');
  await vi.waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(callback('code=the-code')));
  expect(ui.handoff!.answer).not.toHaveBeenCalled();
  ui.handoff = undefined;
  root.unmount();
  root = createRoot(host);
  await show(ConnectMcp, 'Deny');
  await act(async () => press('Deny'));
  expect(assign).toHaveBeenCalledTimes(2);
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
  const answer = Promise.withResolvers<string | null>();
  ui.handoff!.wait.mockReturnValue(answer.promise);
  await show(McpSignIn, 'Review in KRNL OS');
  press('Review in KRNL OS');
  await vi.waitFor(() => expect(ui.handoff!.wait).toHaveBeenCalledTimes(1));
  root.unmount();
  root = createRoot(host);
  // Flush the page's reply handler and any work it queues after unmount.
  await act(async () => answer.resolve(callback('code=the-code')));
  expect(assign).not.toHaveBeenCalled();
});
