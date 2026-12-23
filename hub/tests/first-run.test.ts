// @vitest-environment happy-dom
// The front door: a page there is the app starting, not a web page (no site links, no panel), first run asks one thing at
// a time and makes nothing twice, a local workspace never offers invite codes or Sign out, the Terms sit as two inline
// links (tests/legal-switch.test.ts: never on the Local home), and an invite code is cleaned the way the server cleans it.
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const enter = vi.fn(async (_: { code: string }) => ({
  ok: false as const,
  error: 'That code does not open anything.',
}));
const made = new Map<string, ReturnType<typeof vi.fn>>();
/** The mutation of that name, which answers with an id. */
const call = (name: string) => {
  if (!made.has(name)) made.set(name, vi.fn(async () => (name.startsWith('workspaces') ? 'w1' : 'p1')));
  return made.get(name)!;
};
const queries = new Map<string, unknown>();
const acceptTerms = vi.fn(async () => null);
vi.mock('../src/backend/react', () => ({
  useQuery: (ref: FunctionReference<'query'>) => queries.get(getFunctionName(ref)),
  useMutation: (ref: unknown) => {
    const name = getFunctionName(ref as FunctionReference<'mutation'>);
    if (/rooms/.test(name)) return enter;
    if (/acceptTerms/.test(name)) return acceptTerms;
    return call(name);
  },
  useConvex: () => backend.client,
}));
/** The backend's client. Its `attachments:limits` answer says whether it is the core, which can take an import. */
const backend = vi.hoisted(() => ({
  client: {} as ReturnType<typeof server> & { transport?: { remote: boolean } },
}));
const server = (limits: object) => ({ subscribe: vi.fn(() => () => {}), current: () => limits });
const LEGACY = { error: new Error('Could not find public function for attachments:limits') };
const CORE = { value: { maxBytes: 1, filesAtOnce: 1 } };
const signOut = vi.fn();
vi.mock('../src/auth', () => ({ useAuth: () => ({ signOut, user: null }) }));
const { Front } = await import('../src/shell/Front');
const { FirstRun } = await import('../src/start/FirstRun');
const { NewWorkspace } = await import('../src/start/NewWorkspace');
const { keep, useKept } = await import('../src/start/kept');
const { startOf } = await import('../src/start/steps');
const { TermsGate } = await import('../src/pages/TermsGate');
const { Join } = await import('../src/pages/Join');
const { HomesContext } = await import('../src/homes/context');
const { ThemeProvider } = await import('../src/lib/theme');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  backend.client = server(LEGACY);
  localStorage.clear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  queries.clear();
  made.clear();
  keep('u1', null);
  vi.clearAllMocks();
});

/** A page in the Local home of the desktop window, or hosted (os.krnl.studio, a VPS, Cloud). */
async function render(node: ReactNode, where: 'local' | 'hosted' = 'hosted', path = '/') {
  if (where === 'local') vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'macos' });
  const home = {
    home: { id: where === 'local' ? 'local' : 'vps-1', hostType: where === 'local' ? 'local' : 'vps', name: 'Home' },
  };
  await act(() =>
    root.render(h(HomesContext.Provider, { value: home as never }, h(ThemeProvider, null, h(MemoryRouter, { initialEntries: [path] }, node)))),
  );
}

/** What is on show. The next question of first run is there too, out of sight. */
const shown = () => ([...host.childNodes] as HTMLElement[]).filter((el) => el.style?.display !== 'none');
const text = () => shown().map((el) => el.textContent).join('');
const button = (name: string) =>
  shown().flatMap((el) => [...el.querySelectorAll('button')]).find((b) => b.textContent?.trim() === name);

const type = (field: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
/** What Return does in a field: the form is sent. */
const enterIn = (field: HTMLInputElement) => act(async () => field.form!.requestSubmit());

describe('the frame', () => {
  test('is the frame surface, with one main and no site links', async () => {
    await render(h(Front, null, h('h1', null, 'Hello')));
    expect(host.querySelector('[data-slot="front"]')?.getAttribute('data-surface')).toBe('frame');
    expect(host.querySelectorAll('main')).toHaveLength(1);
    expect(host.querySelector('nav')).toBeNull();
    expect(text()).not.toMatch(/Refunds|DPA|Pricing|Download/);
    expect(host.querySelector('[data-tauri-drag-region]')).toBeNull();
  });

  test('drags the window by its top strip in the desktop window', async () => {
    await render(h(Front, null, 'Hello'), 'local');
    expect(host.querySelector('[data-tauri-drag-region]')).not.toBeNull();
  });
});

describe('first run', () => {
  const me = { _id: 'u1', name: 'You' } as never;
  /** As Home shows it: which question comes from the workspaces there are and what this device kept. */
  function Asking({ workspaces = [] }: { workspaces?: { _id: string; role: 'owner' | 'guest' }[] }) {
    const kept = useKept('u1');
    const start = startOf(workspaces as never, undefined, kept);
    return start && h(FirstRun, { me, start, kept });
  }
  const asks = () => shown()[0]?.querySelector('h1')?.textContent;
  const field = () => shown()[0].querySelector<HTMLInputElement>('.front-big')!;

  test('asks three things one after the other, by keyboard alone', async () => {
    await render(h(Asking));
    expect([asks(), text()]).toEqual(['What should we call you?', expect.stringContaining('1 of 3')]);
    // A name the sign-in did not have is not offered as theirs.
    expect(field().value).toBe('');
    expect(document.activeElement).toBe(field());
    await enterIn(field());
    expect(asks()).toBe('What should we call you?');
    await type(field(), ' Maya ');
    await enterIn(field());
    expect(call('users:rename')).toHaveBeenCalledWith({ name: 'Maya' });

    expect([asks(), text()]).toEqual(['What are you working on?', expect.stringContaining('2 of 3')]);
    expect(document.activeElement).toBe(field());
    await type(field(), 'Harbour');
    await enterIn(field());
    expect(call('workspaces:create')).toHaveBeenCalledOnce();
    expect(call('projects:create')).toHaveBeenCalledWith({
      workspaceId: 'w1',
      name: 'Harbour',
      color: expect.any(String),
    });

    expect([asks(), text()]).toEqual(['Bring your AIs.', expect.stringContaining('3 of 3')]);
  });

  test('the next question is ready out of sight, and asks for nothing until it is its turn', async () => {
    await render(h(Asking));
    expect(host.children).toHaveLength(2);
    const next = host.children[1] as HTMLElement;
    expect([next.style.display, next.querySelector('h1')?.textContent]).toEqual(['none', 'What are you working on?']);
    expect(document.activeElement).toBe(field());
    await type(field(), 'Maya');
    await enterIn(field());
    expect(shown()).toEqual([next]);
    expect(document.activeElement).toBe(next.querySelector('.front-big'));
  });

  test('a closed tab comes back to the same question with what was typed, and makes nothing twice', async () => {
    call('projects:create').mockRejectedValueOnce(new Error('The server is away.'));
    keep('u1', { named: true });
    await render(h(Asking));
    await type(field(), 'Harbour');
    await enterIn(field());
    expect(host.querySelector('[role="alert"]')?.textContent).not.toBe('');
    await act(() => root.unmount());
    root = createRoot(host);
    await render(h(Asking, { workspaces: [{ _id: 'w1', role: 'owner' }] }));
    expect([asks(), field().value]).toEqual(['What are you working on?', 'Harbour']);
    await enterIn(field());
    expect(call('workspaces:create')).toHaveBeenCalledOnce();
    expect(call('projects:create')).toHaveBeenCalledTimes(2);
    expect(asks()).toBe('Bring your AIs.');
  });

  test('looking around first makes the workspace and no project', async () => {
    keep('u1', { named: true });
    await render(h(Asking));
    await act(async () => button("I'll look around first")!.click());
    expect(call('workspaces:create')).toHaveBeenCalledOnce();
    expect(call('projects:create')).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('atlas.start.u1')!).over).toBe('/w/w1/today');
  });

  test('an invited person has two questions and lands in the project they were asked into', async () => {
    queries.set('workspaces:get', { projects: [{ project: { _id: 'p7' } }] });
    await render(h(Asking, { workspaces: [{ _id: 'w1', role: 'guest' }] }));
    expect(text()).toContain('1 of 2');
    await type(field(), 'Bea');
    await enterIn(field());
    expect([asks(), text()]).toEqual(['Bring your AIs.', expect.stringContaining('2 of 2')]);
    await act(async () => button('Do this later')!.click());
    expect(JSON.parse(localStorage.getItem('atlas.start.u1')!).over).toBe('/w/w1/p/p7');
  });

  test('hosted offers an invite code; a workspace on this computer has none', async () => {
    await render(h(Asking));
    expect(text()).toContain('Have an invite code?');
    await act(() => root.unmount());
    root = createRoot(host);
    await render(h(Asking), 'local');
    expect(text()).not.toMatch(/invite/i);
  });
});

describe('another workspace', () => {
  test('links back to the last workspace the person still belongs to', async () => {
    queries.set('users:me', { lastWorkspaceId: 'w2' });
    queries.set('workspaces:mine', [
      { _id: 'w1', name: 'First' },
      { _id: 'w2', name: 'Studio' },
    ]);
    await render(h(NewWorkspace));
    expect(host.querySelector('a[href="/w/w2/today"]')?.textContent).toBe('Back to Studio');
    queries.set('workspaces:mine', [{ _id: 'w1', name: 'First' }]);
    await render(h(NewWorkspace));
    expect(host.querySelector('a[href="/w/w1/today"]')?.textContent).toBe('Back to First');
    queries.set('workspaces:mine', []);
    await render(h(NewWorkspace));
    expect(text()).not.toContain('Back to');
  });

  test('asks for the name only, and creates nothing while it is empty', async () => {
    await render(h(NewWorkspace));
    expect(host.querySelector('h1')?.textContent).toBe('Name your workspace');
    expect(button('Create workspace')?.disabled).toBe(true);
    await enterIn(host.querySelector<HTMLInputElement>('#ws-name')!);
    expect(call('workspaces:create')).not.toHaveBeenCalled();
    expect(text()).not.toMatch(/room/i);
  });

  test('offers the import only where the server can take it', async () => {
    const again = async () => {
      await act(() => root.unmount());
      root = createRoot(host);
      await render(h(NewWorkspace));
      await act(async () => {});
    };
    // The legacy hosted backend has no attachments:limits and no import route.
    await render(h(NewWorkspace));
    await act(async () => {});
    expect(backend.client.subscribe).toHaveBeenCalledWith('attachments:limits', {}, expect.any(Function));
    expect(text()).not.toContain('Import a workspace export');
    // The core has both.
    backend.client = server(CORE);
    await again();
    expect(text()).toContain('Import a workspace export');
    // A remote home in the desktop app is a core, but the app cannot send it an import.
    backend.client = { ...server(CORE), transport: { remote: true } };
    await again();
    expect(text()).not.toContain('Import a workspace export');
  });

  test('hosted offers an invite code; local never does', async () => {
    await render(h(NewWorkspace));
    expect(text()).toContain('Have an invite code?');
    await act(() => root.unmount());
    root = createRoot(host);
    await render(h(NewWorkspace), 'local');
    expect(text()).not.toMatch(/invite/i);
  });

  test('offers servers and KRNL Cloud only in the desktop app (src/homes/__tests__/cloud.test.tsx has those)', async () => {
    for (const where of ['hosted', 'local'] as const) {
      await render(h(NewWorkspace), where);
      expect(text()).not.toMatch(/Connect to a server|KRNL Cloud/);
      await act(() => root.unmount());
      root = createRoot(host);
    }
  });
});

describe('the Terms gate', () => {
  test('links the two documents inline and agrees with one ink button', async () => {
    await render(h(TermsGate, { again: false }));
    const links = [...host.querySelectorAll('h1 + p a')].map((a) => a.getAttribute('href'));
    expect(links).toEqual(['/terms', '/privacy']);
    const agree = button('I agree')!;
    expect(agree.dataset.variant).toBe('primary');
    await act(async () => agree.click());
    expect(acceptTerms).toHaveBeenCalledOnce();
  });

  test('offers Sign out: only a hosted or remote home asks, and there is an account to leave', async () => {
    await render(h(TermsGate, { again: false }));
    expect(button('Sign out')).toBeDefined();
  });
});

describe('join with a code', () => {
  // A code in the link waits until it is known whether this is their first workspace.
  beforeEach(() => {
    queries.set('users:me', { _id: 'u1' });
    queries.set('workspaces:mine', [{ _id: 'w1' }]);
  });

  test('a code in the link is cleaned as the server cleans it and joins at once', async () => {
    await render(h(Routes, null, h(Route, { path: '/join/:code?', element: h(Join) })), 'hosted', '/join/abcd–1234');
    expect(enter).toHaveBeenCalledWith({ code: 'ABCD1234' });
    const slots = [...host.querySelectorAll('[data-slot="input-otp-slot"]')].map((s) => s.textContent);
    expect(slots).toEqual(['A', 'B', 'C', 'D', '1', '2', '3', '4']);
    expect(host.querySelector('h1')?.textContent).toBe('Join with a code.');
    expect(host.querySelector('#room-code-error')?.textContent).toBe('That code does not open anything.');
    expect(text()).not.toMatch(/room/i);
  });

  test('a refused code puts focus back in the code field', async () => {
    // A browser takes focus from a field while it is disabled, as it is during the join.
    enter.mockImplementationOnce(async () => {
      (document.activeElement as HTMLElement | null)?.blur();
      return { ok: false, error: 'That code does not open anything.' };
    });
    await render(h(Routes, null, h(Route, { path: '/join/:code?', element: h(Join) })), 'hosted', '/join/abcd-1234');
    expect(host.querySelector('#room-code-error')?.textContent).toBe('That code does not open anything.');
    const input = host.querySelector<HTMLInputElement>('#room-code')!;
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(input);
  });

  test('into a first workspace, first run asks its questions before it opens the project', async () => {
    queries.set('workspaces:mine', []);
    enter.mockResolvedValueOnce({ ok: true, workspaceId: 'w5', projectId: 'p5' } as never);
    const pages = [h(Route, { key: 'join', path: '/join/:code?', element: h(Join) }), h(Route, { key: 'home', path: '/', element: 'Home' })];
    await render(h(Routes, null, pages), 'hosted', '/join/abcd-1234');
    expect(text()).toBe('Home');
    expect(JSON.parse(localStorage.getItem('atlas.start.u1')!)).toEqual({ workspaceId: 'w5', to: '/w/w5/p/p5' });
  });

  test('a short code says how long a code is, in invite words', async () => {
    await render(h(Join));
    const form = host.querySelector('form')!;
    await act(async () => form.requestSubmit());
    expect(host.querySelector('#room-code-error')?.textContent).toBe('An invite code has 8 letters and numbers.');
    expect(enter).not.toHaveBeenCalled();
  });
});
