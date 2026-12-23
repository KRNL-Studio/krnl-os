// @vitest-environment happy-dom
// Another space's projects in the sidebar as the app opens again: they stand where they last stood until that space has answered.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { OtherSpace, Spaces } from '../src/spaces/context';
import type { WorkspaceData } from '../src/shell/workspace';

vi.mock('../src/backend/react', () => ({
  useQuery: () => undefined,
  useMutation: () => async () => '',
  useConvex: () => ({ subscribe: () => () => {}, current: () => ({ value: undefined, error: null, loaded: false }) }),
  useHomeAnswering: () => ({ answering: true, retry: () => {} }),
}));
vi.mock('../src/auth', () => ({ useAuth: () => ({ signOut: () => {}, user: null }) }));
const { Rail } = await import('../src/shell/Rail');
const { keepFrame } = await import('../src/shell/firstFrame');
const { SpacesContext } = await import('../src/spaces/context');
const { WorkspaceContext } = await import('../src/shell/workspace');
const { SidebarProvider } = await import('../src/components/ui/sidebar');
const { ThemeProvider } = await import('../src/lib/theme');

const space = (id: string, name: string, ...projects: string[]) =>
  ({
    workspace: { _id: id, name },
    me: { _id: 'me', role: 'owner', name: 'Maya Chen' },
    channels: [],
    folders: [],
    perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' },
    projects: projects.map((p) => ({
      project: { _id: `${id}-${p}`, name: p, color: '#b45309' },
      perms: { issues: 'edit' },
    })),
  }) as unknown as WorkspaceData;
const mine = space('own', 'Maya', 'Garden');
const other = (id: string, data?: WorkspaceData, state: OtherSpace['state'] = 'ready') =>
  ({
    id,
    name: id,
    kind: 'team',
    role: 'owner',
    state,
    count: null,
    address: `https://${id}.krnl.example`,
    data,
  }) as unknown as OtherSpace;
const studio = space('studio', 'Studio', 'Harbour');
const client = space('client', 'Client', 'Ferry');

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('innerHeight', 1200);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  localStorage.clear();
  vi.unstubAllGlobals();
});

const show = (spaces: Partial<Spaces>, data = mine) =>
  act(async () =>
    root.render(
      h(
        MemoryRouter,
        { initialEntries: [`/w/${data.workspace._id}/today`] },
        h(
          ThemeProvider,
          null,
          h(
            SpacesContext.Provider,
            { value: { others: [], closely: () => () => {}, ...spaces } },
            h(WorkspaceContext, { value: data }, h(SidebarProvider, null, h(Rail, { key: data.workspace._id, data }))),
          ),
        ),
      ),
    ),
  );
const projects = () =>
  [...host.querySelectorAll<HTMLAnchorElement>('.rail-project')].map((a) => a.querySelector('.rail-word')!.textContent);
/** What sets how tall the list is: its rows, and the line above each space but the first. */
const rows = () =>
  `${host.querySelector<HTMLElement>('.rail')!.style.getPropertyValue('--rail-rows')} ${host.querySelectorAll('[data-divided]').length}`;
/** The app was open with both spaces there, and is opened again. */
const reopen = async () => {
  await show({ kind: 'personal', others: [other('studio', studio), other('client', client)] });
  expect(projects()).toEqual(['Garden', 'Harbour', 'Ferry']);
  keepFrame(host);
  const height = rows();
  await act(() => root.unmount());
  root = createRoot(host);
  return height;
};

test('another space keeps its rows until it has answered, so the sidebar never jumps', async () => {
  const before = await reopen();
  await show({});
  expect(projects()).toEqual(['Garden', 'Harbour', 'Ferry']);
  expect(rows()).toBe(before);
  // A drawing is not a link yet.
  expect(host.querySelector('[inert]')!.textContent).toContain('Harbour');

  await show({ kind: 'personal', others: [other('studio', studio), other('client')] });
  expect(projects()).toEqual(['Garden', 'Harbour', 'Ferry']);
  expect(rows()).toBe(before);
  expect(host.querySelector('[inert]')!.textContent).not.toContain('Harbour');

  await show({ kind: 'personal', others: [other('studio', studio), other('client', client)] });
  expect(projects()).toEqual(['Garden', 'Harbour', 'Ferry']);
  expect(host.querySelector('[inert]')).toBeNull();
});

test('a space that is gone, asleep or slow leaves nothing behind once that is known', async () => {
  await reopen();
  await show({ kind: 'personal', others: [other('client', undefined, 'slow')] });
  expect(projects()).toEqual(['Garden']);
});

test('what one workspace last showed is never drawn in another', async () => {
  await reopen();
  await show({}, space('w9', 'Elsewhere', 'Lighthouse'));
  expect(projects()).toEqual(['Lighthouse']);
});
