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
vi.mock('../src/shell/PageHeader', () => ({
  PageHeader: () => null,
  PageBody: ({ children }: { children?: unknown }) => children,
}));
vi.mock('../src/shell/crumbs', () => ({ homeCrumb: () => ({ label: 'Home' }) }));
vi.mock('../src/folders/model', () => ({ useFolders: () => ({ path: () => '' }) }));
vi.mock('../src/chat/Composer', () => ({ useMentionables: () => [] }));
vi.mock('../src/agents/useRunAvailability', () => ({ useRunAvailability: () => undefined }));

const { DevmodePage } = await import('../src/devmode/DevmodePage');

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
});

async function show(origin: string, signing: boolean | undefined) {
  dom.happyDOM.setURL(`${origin}/w/ws1/p/p1/devmode`);
  ui.signing = signing;
  await act(() => root.render(createElement(DevmodePage)));
  return host.textContent ?? '';
}

// The overhaul's quiet copy (spec 6.4: never "on this server").
const BANNER = 'Signing is not configured';
// "this Mac" on a Mac, "this computer" elsewhere (spec 6.6).
const LOCAL = /The snippet and the Test panel work only for apps that run on this (Mac|computer) too/;

test('the local app says the snippet works only on this computer, and has no signing banner once it signs', async () => {
  const text = await show('http://127.0.0.1:47107', true);
  expect(text).toMatch(LOCAL);
  expect(text).toContain('at 127.0.0.1:47107');
  // The issuer the app's handler needs, since the package's example names the hosted one.
  expect(text).toContain("give the app's dev mode handler this issuer: http://127.0.0.1:47107.");
  expect(text).toContain('<script src="http://127.0.0.1:47107/devmode.js" data-site="site1" async></script>');
  expect(text).toMatch(/It loads from this (Mac|computer), so it works only here\./);
  expect(text).not.toContain(BANNER);
});

test('a server without keys still shows the banner, and a hosted address no local note', async () => {
  const text = await show('https://os.krnl.studio', false);
  expect(text).toContain(BANNER);
  expect(text).not.toMatch(LOCAL);
  expect(text).not.toContain('works only here');
});

test('nothing about signing shows while the answer is loading', async () => {
  expect(await show('https://os.krnl.studio', undefined)).not.toContain(BANNER);
});
