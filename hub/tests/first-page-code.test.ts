// @vitest-environment happy-dom
// The first page missed its own code by a moment. React then showed a wait, and held the page back for 300 ms after it. The clock stands
// still here, so what React holds back never comes.
import { createElement } from 'react';
import { MemoryRouter } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

const WORKSPACE = '/w/m570pc2nfafw9t8e6dc7v8p7xg8kc000';
type Answer = { done: () => void; fail: (error: Error) => void };
const app = vi.hoisted(() => ({
  me: { terms: undefined } as object | null,
  drawn: 0,
  refreshAll: vi.fn(),
  /** What holds a page's code back, by name. */
  late: {} as Record<string, Promise<unknown> | undefined>,
  /** The one whose code never comes. */
  missing: '',
  ensure: undefined as Answer | undefined,
}));

vi.mock('../src/backend/react', () => {
  const backend = { refreshAll: app.refreshAll };
  const ensure = () => new Promise<void>((done, fail) => (app.ensure = { done, fail }));
  return {
    useConvex: () => backend,
    useHomeAnswering: () => ({ answering: true, retry: () => {} }),
    useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
    useMutation: () => ensure,
    useQuery: () => app.me,
  };
});
vi.mock('../src/auth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../src/world/LivingPrint', () => ({ LivingPrint: () => null }));
/** A file of the app, unless it is the one that is missing. */
const file = async (name: string, part: () => unknown) => {
  await app.late[name];
  return {
    get [name]() {
      if (app.missing !== name) return part();
      throw new TypeError(`Failed to fetch dynamically imported module: /assets/${name}-old.js`);
    },
  };
};
const Shell = async () => {
  const [{ Outlet }, { PanelBoundary }] = await Promise.all([
    import('react-router'),
    import('../src/shell/PanelBoundary'),
  ]);
  const page = () => createElement(PanelBoundary, { label: 'page', children: createElement(Outlet) });
  return file('Shell', () => () => (app.drawn++, createElement('main', null, 'The shell. ', page())));
};

/** Long enough for all that waits on no clock. */
const settle = async () => {
  for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r));
};
let host: HTMLElement;
let close: () => void;
async function open(path: string) {
  const [{ createRoot }, { App }] = await Promise.all([import('react-dom/client'), import('../src/app/App')]);
  const { MemoryRouter: Router } = await import('react-router');
  host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  close = () => root.unmount();
  window.history.replaceState(null, '', path);
  root.render(createElement(Router as typeof MemoryRouter, { initialEntries: [path] }, createElement(App)));
  await settle();
}

// One clock for them all: React keeps the one it was loaded with.
beforeAll(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] }));
afterAll(() => void vi.useRealTimers());
beforeEach(() => {
  vi.resetModules();
  vi.doMock('../src/shell/Shell', Shell);
  vi.doMock('../src/today/Today', () => file('Today', () => () => 'Today.'));
  vi.doMock('../src/docs/DocsPage', () => file('WorkspaceDocs', () => () => 'The library.'));
  vi.doMock('../src/docs/DocPage', () => file('DocPage', () => () => 'The doc.'));
  Object.assign(app, { me: { terms: undefined }, drawn: 0, late: {}, missing: '', ensure: undefined });
  app.refreshAll.mockClear();
  // Someone who comes back.
  localStorage.setItem('atlas.session', '1');
});
afterEach(() => {
  close();
  host.remove();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each(['Shell', 'Today'])(
  'the first page is drawn as soon as its code is in, however late the code of %s',
  async (part) => {
    let come = () => {};
    app.late[part] = new Promise<void>((r) => (come = r));
    await open(`${WORKSPACE}/today`);
    expect(host.textContent).toBe('Opening KRNL OS');
    come();
    await settle();
    expect(host.textContent).toBe('The shell. Today.');
  },
);

test('the first page is not drawn again when the core has made sure of the user', async () => {
  await open(`${WORKSPACE}/today`);
  expect(host.textContent).toBe('The shell. Today.');
  const { drawn } = app;
  app.ensure!.done();
  await settle();
  expect(app.drawn).toBe(drawn);
  expect(app.refreshAll).not.toHaveBeenCalled();
});

test('someone the core did not know is asked about again once it does', async () => {
  app.me = null;
  await open(`${WORKSPACE}/today`);
  expect(host.textContent).toBe('Opening KRNL OS');
  expect(app.refreshAll).not.toHaveBeenCalled();
  app.ensure!.done();
  await settle();
  expect(app.refreshAll).toHaveBeenCalledOnce();
});

describe('code that never comes', () => {
  const DOC = `${WORKSPACE}/docs/kd70pc2nfafw9t8e6dc7v8p7xg8kc000`;
  const files = [
    ['Shell', `${WORKSPACE}/today`, ''],
    ['Today', `${WORKSPACE}/today`, 'The shell. '],
    ['WorkspaceDocs', DOC, 'The shell. '],
  ];
  const reload = vi.fn();
  /** The page asks a second time for a file that failed. React holds back what comes of that for 300 ms, and nothing else may wait. */
  const openWithout = async (name: string, path: string) => {
    app.missing = name;
    await open(path);
    await vi.advanceTimersByTimeAsync(300);
    await settle();
  };
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(window.location, 'reload').mockImplementation(reload.mockClear());
    vi.stubGlobal('fetch', async () => new Response());
  });

  test.each(files)('without %s the page is loaded once more, by itself', async (name, path) => {
    await openWithout(name, path);
    expect(reload).toHaveBeenCalledOnce();
  });

  test.each(files)('without %s after that, the page says so and offers Reload', async (name, path, around) => {
    sessionStorage.setItem('atlas.chunkReload', String(Date.now()));
    await openWithout(name, path);
    expect(host.textContent).toBe(`${around}This page could not load. Reload to open itReload`);
    expect(host.querySelector('button')!.disabled).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    // With no shell round them the words stand on the window's ground. In the paper's ink nobody could see them there.
    expect(host.querySelector('[role="alert"]')!.closest('[data-surface]')?.getAttribute('data-surface')).toBe(
      around ? undefined : 'frame',
    );
  });
});
