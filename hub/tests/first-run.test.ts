// @vitest-environment happy-dom
// S10, signed out and first run (docs/design/kernel-ui-spec.md 6.9 and 7): the frame is the app starting, not a web
// page (no site links, no panel, the texture), a local workspace never offers invite codes or Sign out, the Terms
// sit as two inline links, and an invite code is cleaned the way the server cleans it.
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const enter = vi.fn(async (_: { code: string }) => ({
  ok: false as const,
  error: 'That code does not open anything.',
}));
const create = vi.fn(async (_: { name: string }) => 'w1');
const acceptTerms = vi.fn(async () => null);
vi.mock('../src/backend/react', () => ({
  useQuery: () => undefined,
  useMutation: (ref: unknown) => {
    const name = getFunctionName(ref as FunctionReference<'mutation'>);
    if (/rooms/.test(name)) return enter;
    if (/acceptTerms/.test(name)) return acceptTerms;
    return create;
  },
  useConvex: () => backend.client,
}));
/** The backend's client. Its `attachments:limits` answer says whether it is the core, which can take an import. */
const backend = vi.hoisted(() => ({ client: {} as { query?: (name: string) => Promise<unknown>; transport?: { remote: boolean } } }));
const LEGACY = () => Promise.reject(new Error('Could not find public function for attachments:limits'));
const CORE = () => Promise.resolve({ maxBytes: 1, filesAtOnce: 1 });
const signOut = vi.fn();
vi.mock('../src/auth', () => ({ useAuth: () => ({ signOut, user: null }) }));
// The texture paints on a canvas, which happy-dom does not draw: the field's own tests cover it.
vi.mock('../src/components/texture/TextureField', () => ({
  TextureField: ({ surface }: { surface: string }) => h('div', { 'data-texture-field': surface }),
}));

const { AuthFrame } = await import('../src/shell/AuthFrame');
const { Welcome } = await import('../src/pages/Welcome');
const { TermsGate } = await import('../src/pages/TermsGate');
const { Join } = await import('../src/pages/Join');
const { HomesContext } = await import('../src/homes/context');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  backend.client = { query: LEGACY };
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** A page in the Local home of the desktop window, or hosted (os.krnl.studio, a VPS, Cloud). */
async function render(node: ReactNode, where: 'local' | 'hosted' = 'hosted', path = '/') {
  if (where === 'local') vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'macos' });
  const home = {
    home: { id: where === 'local' ? 'local' : 'vps-1', hostType: where === 'local' ? 'local' : 'vps', name: 'Home' },
  };
  await act(() =>
    root.render(h(HomesContext.Provider, { value: home as never }, h(MemoryRouter, { initialEntries: [path] }, node))),
  );
}

const text = () => host.textContent ?? '';
const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);

describe('the frame', () => {
  test('has the texture on the chrome and no site links, panel or wordmark', async () => {
    await render(h(AuthFrame, null, 'Hello'));
    const frame = host.querySelector('[data-slot="auth-frame"]')!;
    expect(frame.className).toContain('bg-sidebar');
    expect(host.querySelector('[data-texture-field="chrome"]')).not.toBeNull();
    expect(host.querySelector('nav[aria-label="Site links"]')).toBeNull();
    expect(text()).not.toMatch(/Refunds|DPA|Pricing|Download/);
    expect(host.querySelector('[data-tauri-drag-region]')).toBeNull();
  });

  test('the mark sits on no tile and takes the ink of the theme', async () => {
    await render(h(Welcome));
    const mark = host.querySelector('svg[data-slot="auth-mark"]')!;
    expect(mark).not.toBeNull();
    expect(mark.hasAttribute('data-krnl-mark')).toBe(true);
    expect(mark.querySelector('rect')).toBeNull();
    expect(mark.getAttribute('class')).toContain('text-foreground');
  });

  test('drags the window by its top strip in the desktop window', async () => {
    await render(h(AuthFrame, null, 'Hello'), 'local');
    expect(host.querySelector('[data-tauri-drag-region]')).not.toBeNull();
  });
});

describe('first run', () => {
  test('asks for the name only, and creates nothing while it is empty', async () => {
    await render(h(Welcome));
    expect(host.querySelector('h1')?.textContent).toBe('Name your workspace');
    expect(button('Create workspace')?.disabled).toBe(true);
    expect(text()).not.toMatch(/room/i);
  });

  test('offers the import only where the server can take it', async () => {
    const again = async () => {
      await act(() => root.unmount());
      root = createRoot(host);
      await render(h(Welcome));
      await act(async () => {});
    };
    // The legacy hosted backend has no attachments:limits and no import route.
    const query = vi.fn(LEGACY);
    backend.client = { query };
    await render(h(Welcome));
    await act(async () => {});
    expect(query).toHaveBeenCalledWith('attachments:limits', {});
    expect(text()).not.toContain('Import a workspace export');
    // The core has both.
    backend.client = { query: CORE };
    await again();
    expect(text()).toContain('Import a workspace export');
    // A remote home in the desktop app is a core, but the app cannot send it an import.
    backend.client = { query: CORE, transport: { remote: true } };
    await again();
    expect(text()).not.toContain('Import a workspace export');
  });

  test('hosted offers an invite code as a quiet link; local never does', async () => {
    await render(h(Welcome));
    expect(text()).toContain('Have an invite code?');
    await act(() => root.unmount());
    root = createRoot(host);
    await render(h(Welcome), 'local');
    expect(text()).not.toMatch(/invite/i);
  });

  test('offers servers and KRNL Cloud only in the desktop app (src/homes/__tests__/cloud.test.tsx has those)', async () => {
    for (const where of ['hosted', 'local'] as const) {
      await render(h(Welcome), where);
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

  test('Sign out is for a hosted account only', async () => {
    await render(h(TermsGate, { again: false }));
    expect(button('Sign out')).toBeDefined();
    await act(() => root.unmount());
    root = createRoot(host);
    await render(h(TermsGate, { again: false }), 'local');
    expect(button('Sign out')).toBeUndefined();
    expect(text()).not.toMatch(/sign out/i);
  });
});

describe('join with a code', () => {
  test('a code in the link is cleaned as the server cleans it and joins at once', async () => {
    await render(h(Routes, null, h(Route, { path: '/join/:code?', element: h(Join) })), 'hosted', '/join/abcd–1234');
    expect(enter).toHaveBeenCalledWith({ code: 'ABCD1234' });
    const slots = [...host.querySelectorAll('[data-slot="input-otp-slot"]')].map((s) => s.textContent);
    expect(slots).toEqual(['A', 'B', 'C', 'D', '1', '2', '3', '4']);
    expect(host.querySelector('h1')?.textContent).toBe('Join with a code');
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

  test('a short code says how long a code is, in invite words', async () => {
    await render(h(Join));
    const form = host.querySelector('form')!;
    await act(async () => form.requestSubmit());
    expect(host.querySelector('#room-code-error')?.textContent).toBe('An invite code has 8 letters and numbers.');
    expect(enter).not.toHaveBeenCalled();
  });
});
