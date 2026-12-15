// @vitest-environment happy-dom
// N makes one doc, however often it is pressed before the first one opens. Pressing it twice, or N and then the
// menu's "New doc", used to make two docs.
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import type { Perms } from '../src/shell/access';

let finish: (id: string) => void = () => {};
const create = vi.fn(() => new Promise<string>((done) => (finish = done)));

vi.stubGlobal('navigator', { platform: 'Linux x86_64', userAgent: 'test', clipboard: undefined });
vi.mock('../src/backend/react', () => ({
  useQuery: () => undefined,
  useMutation: () => create,
  useConvex: () => ({}),
}));

const { CommandMenu } = await import('../src/shell/CommandMenu');
const { ThemeProvider } = await import('../src/lib/theme');
const { SidebarProvider } = await import('../src/components/ui/sidebar');
vi.unstubAllGlobals();

const FULL: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const workspace = {
  workspace: { _id: 'w1', name: 'Verify', color: '#888888' },
  me: { role: 'owner' },
  perms: FULL,
  projects: [{ project: { _id: 'p1', name: 'Launch', color: '#4f46e5' }, perms: FULL }],
  channels: [],
  folders: [],
} as unknown as WorkspaceData;

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

function Where() {
  return createElement('output', { id: 'where' }, useLocation().pathname);
}

function Harness() {
  const [open, setOpen] = useState(false);
  return createElement(
    SidebarProvider,
    null,
    createElement(CommandMenu, {
      open,
      onOpenChange: setOpen,
      onNewProject: () => {},
      onInvite: () => {},
      onNewAppPage: () => {},
    }),
    createElement(Where),
  );
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  create.mockClear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(() =>
    root.render(
      createElement(
        ThemeProvider,
        null,
        createElement(
          MemoryRouter,
          { initialEntries: ['/w/w1/inbox'] },
          createElement(WorkspaceContext, { value: workspace }, createElement(Harness)),
        ),
      ),
    ),
  );
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function press(key: string) {
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
  // Shell keys wait a tick for the page to take them first (afterPages).
  await act(() => new Promise<void>((done) => setTimeout(done, 0)));
}

const where = () => document.querySelector('#where')?.textContent;

test('N pressed twice before the doc opens makes one doc', async () => {
  await press('n');
  await press('n');
  expect(create).toHaveBeenCalledTimes(1);
  await act(async () => finish('d1'));
  expect(where()).toBe('/w/w1/docs/d1');
});

test('once the first doc has opened, N makes another', async () => {
  await press('n');
  await act(async () => finish('d1'));
  await press('n');
  expect(create).toHaveBeenCalledTimes(2);
});
