// The Dev mode page, rendered for real with the backend and workspace hooks mocked: what it says about
// signing, and that the local app (on a loopback address) says its snippet works only on this computer.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getFunctionName, type FunctionReference } from 'convex/server';

const dom = await vi.hoisted(async () => {
  const { Window } = await import('happy-dom');
  const window = new Window({ url: 'http://127.0.0.1:47107/w/ws1/p/p1/devmode' });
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

const ui = vi.hoisted(() => ({
  signing: undefined as boolean | undefined,
  sites: { sites: [{ _id: 'site1', name: 'Stories', origins: ['http://localhost:5173'] }], canManage: true },
}));

vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(),
  useQuery: (ref: FunctionReference<'query'>) => {
    const name = getFunctionName(ref);
    if (name === 'devmode:signing') return ui.signing;
    if (name === 'devmode:sites') return ui.sites;
    return undefined;
  },
}));
vi.mock('react-router', () => ({ useParams: () => ({ projectId: 'p1' }) }));
vi.mock('../src/shell/workspace', () => ({
  useProject: () => ({ project: { _id: 'p1', name: 'Stories' } }),
  useWorkspace: () => ({ workspace: { _id: 'ws1', name: 'KRNL' }, me: { kind: 'human', role: 'owner' } }),
}));
vi.mock('../src/shell/PageBody', () => ({
  PageHeading: () => null,
  PageBody: ({ children }: { children: unknown }) => children,
}));
vi.mock('../src/shell/crumbs', () => ({ homeCrumb: () => ({ label: 'Home' }) }));
vi.mock('../src/folders/model', () => ({ useFolders: () => ({ path: () => '' }) }));
vi.mock('../src/chat/mentionables', () => ({ useMentionables: () => [] }));
vi.mock('../src/agents/useRunAvailability', () => ({ useRunAvailability: () => undefined }));

const { DevmodePage } = await import('../src/devmode/DevmodePage');
const { HomesContext } = await import('../src/homes/context');

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
});

/** The page at an address. `desktop` opens it in the desktop window's Local home, which carries `__KRNL_LOCAL__`. */
async function show(origin: string, signing: boolean | undefined, desktop = false) {
  dom.happyDOM.setURL(`${origin}/w/ws1/p/p1/devmode`);
  ui.signing = signing;
  if (desktop) Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 't' }, configurable: true });
  const home = { home: { id: desktop ? 'local' : 'hand', hostType: 'local', name: 'Local' } };
  await act(() =>
    root.render(createElement(HomesContext.Provider, { value: home as never }, createElement(DevmodePage))),
  );
  return host.textContent ?? '';
}

const BANNER = 'Signing is not configured, so the Test panel cannot sign anyone in';
const { isMac } = await import('../src/lib/keys');
const LOCAL = `The snippet and the Test panel work only for apps that run on ${isMac ? 'this Mac' : 'this computer'} too`;

test('the local app says the snippet works only on this computer, and has no signing banner once it signs', async () => {
  const text = await show('http://127.0.0.1:47107', true);
  expect(text).toContain(LOCAL);
  // The issuer the app's handler needs, since the package's example names the hosted one.
  expect(text).toContain("Set their dev mode handler's issuer to http://127.0.0.1:47107.");
  expect(text).toContain('<script src="http://127.0.0.1:47107/devmode.js" data-site="site1" async></script>');
  expect(text).not.toContain(BANNER);
});

test('the page leads with its sites: the local note comes after them, and says what a pin is', async () => {
  const text = await show('http://127.0.0.1:47107', true);
  expect(text.indexOf('Stories')).toBeLessThan(text.indexOf(LOCAL));
  expect(text.indexOf('devmode.js')).toBeLessThan(text.indexOf(LOCAL));
  expect(text).toContain('A pin dropped on a page there becomes an issue here.');
  expect(text).toContain('Issues pinned on it go to the backlog');
  // One short note, not three paragraphs.
  expect(host.querySelectorAll('[role="note"]')).toHaveLength(1);
  expect(host.querySelector('[role="note"]')?.querySelectorAll('p')).toHaveLength(0);
});

test('a server without keys still shows the banner, and a hosted address no local note', async () => {
  const text = await show('https://os.krnl.studio', false);
  expect(text).toContain(BANNER);
  expect(text).not.toContain(LOCAL);
  expect(text).not.toContain('issuer');
});

const DESKTOP = 'Connect on a site asks you to approve it here, in the KRNL OS window.';

test('the desktop app says where Connect is approved', async () => {
  const text = await show('http://127.0.0.1:47107', true, true);
  expect(text).toContain(LOCAL);
  expect(text).toContain(DESKTOP);
});

test('a core started by hand on this computer, whose browser has the launch token, has no such warning', async () => {
  expect(await show('http://127.0.0.1:47107', true)).not.toContain(DESKTOP);
  expect(await show('https://os.krnl.studio', true)).not.toContain(DESKTOP);
});

test('nothing about signing shows while the answer is loading', async () => {
  expect(await show('https://os.krnl.studio', undefined)).not.toContain(BANNER);
});
