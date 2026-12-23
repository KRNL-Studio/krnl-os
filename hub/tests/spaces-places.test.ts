// @vitest-environment happy-dom
// The ways to a person's other spaces: a link, a move, and the Projects page with each space under its own name.
import { act, createElement as h, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { OtherSpace } from '../src/spaces/context';
import type { WorkspaceData } from '../src/shell/workspace';

const place = vi.hoisted(() => ({ desktop: false, homes: [] as { id: string; endpointUrl: string }[], opened: [] as unknown[] }));
vi.mock('../src/shell/locality', () => ({ inDesktopWindow: () => place.desktop, useLocality: () => 'hosted', useServerPlatform: () => undefined }));
vi.mock('../src/homes/context', () => ({
  useHomesContext: () => ({ registry: { list: () => place.homes } }),
  openPlace: (_: unknown, home: string, path: string) => void place.opened.push([home, path]),
}));
vi.mock('../src/auth', () => ({ useAuth: () => ({ user: { id: 'me' }, signOut: vi.fn() }) }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/world/stills', () => ({ usePoster: () => undefined }));
const { ConvexReactClient } = await import('../src/backend/client');
const { ConvexProvider } = await import('../src/backend/react');
const { ProjectsPage } = await import('../src/pages/Projects');
const { ShellActions, WorkspaceContext } = await import('../src/shell/workspace');
const { linkTo, SpacesContext } = await import('../src/spaces/context');
const { SpaceLink } = await import('../src/spaces/SpaceLink');

const STUDIO = 'https://studio.krnl.example';
const data = (id: string, name: string, role: string, ...projects: string[]) =>
  ({
    workspace: { _id: id, name }, me: { _id: `me-${id}`, role, name: 'Sam Lee' }, channels: [], perms: {},
    projects: projects.map((p) => ({ project: { _id: `${id}-${p}`, name: p, status: 'active' }, perms: { issues: 'edit' }, channels: [] })),
  }) as unknown as WorkspaceData;
const asked: { home: string; path: string }[] = [];
const client = (home: string) =>
  new ConvexReactClient('', {
    transport: {
      homeId: home, remote: false, origin: '', realtime: () => null,
      async fetch(path, init) {
        const { calls = [] } = (init?.body ? JSON.parse(String(init.body)) : {}) as { calls?: { path: string }[] };
        if (path === '/api/rpc') asked.push(...calls.map((c) => ({ home, path: c.path })));
        return Response.json({ results: calls.map(() => ({ status: 'success', value: [] })) });
      },
    },
  });
const other = (more: Partial<OtherSpace>): OtherSpace =>
  ({ id: 's', name: 'Studio', kind: 'team', role: 'member', state: 'ready', count: null, client: clients[1], address: STUDIO, ...more }) as OtherSpace;

let clients: InstanceType<typeof ConvexReactClient>[];
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  Object.assign(place, { desktop: false, homes: [], opened: [] });
  asked.length = 0;
  clients = [client('home'), client('studio')];
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  for (const c of clients) await c.close();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const draw = (it: React.ReactNode) =>
  act(async () => root.render(h(ConvexProvider, { client: clients[0], children: h(MemoryRouter, { initialEntries: ['/w/own/projects'] }, it) })));

test('a page of another space is at its own address, and at its door until it has said what it is', () => {
  const there = data('ws', 'Studio', 'member');
  expect(linkTo(other({ data: there }), 'inbox')).toBe(`${STUDIO}/w/ws/inbox`);
  expect(linkTo(other({}), 'inbox')).toBe(`${STUDIO}/`);
  // On the same server it is only another workspace.
  expect(linkTo(other({ address: undefined, id: 'ws2' }), 'inbox')).toBe('/w/ws2/inbox');
});

test('the desktop app opens another space as a home it has, or in the browser, and never in its own window', async () => {
  place.desktop = true;
  place.homes = [{ id: 'home_studio', endpointUrl: STUDIO }];
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  await draw(h(Fragment, null, h(SpaceLink, { to: `${STUDIO}/w/ws/inbox?a=1` }, 'Known'), h(SpaceLink, { to: 'https://client.krnl.example/' }, 'New')));
  const [known, fresh] = host.querySelectorAll('a');
  const click = (a: HTMLElement) => {
    const e = new MouseEvent('click', { bubbles: true, cancelable: true });
    act(() => void a.dispatchEvent(e));
    return e.defaultPrevented;
  };
  expect(click(known)).toBe(true);
  expect(place.opened).toEqual([['home_studio', '/w/ws/inbox?a=1']]);
  expect(open).not.toHaveBeenCalled();
  expect(click(fresh)).toBe(true);
  expect(open).toHaveBeenCalledExactlyOnceWith('https://client.krnl.example/', '_blank', 'noopener');
});

test('Projects shows each space under its name, with links to where it is, and a sleeping one without waking it', async () => {
  const others = [
    other({ data: data('ws', 'Studio', 'member', 'Website', 'Film') }),
    other({ id: 'n', name: 'Northwind', kind: 'shared', role: 'guest', address: 'https://north.krnl.example', data: data('nw', 'Northwind', 'guest') }),
    other({ id: 'a', name: 'Acorn', state: 'asleep', count: { unread: 3, waiting: 2, at: 1 }, address: 'https://acorn.krnl.example' }),
  ];
  const mine = data('own', 'Sam’s own', 'owner', 'Launch');
  await draw(
    h(SpacesContext.Provider, { value: { others, closely: () => () => {} } },
      h(WorkspaceContext.Provider, { value: mine }, h(ShellActions.Provider, { value: { newProject: vi.fn() } as never }, h(ProjectsPage)))),
  );
  const sections = [...host.querySelectorAll('.wall-spaces > section')];
  expect(sections.map((s) => s.getAttribute('aria-label'))).toEqual(['Sam’s own', 'Studio', 'Northwind', 'Acorn']);
  const links = (s: Element) => [...s.querySelectorAll('a')].map((a) => a.getAttribute('href'));
  expect(links(sections[0])).toEqual(['/w/own/p/own-Launch']);
  expect(links(sections[1])).toEqual([`${STUDIO}/w/ws/p/ws-Website`, `${STUDIO}/w/ws/p/ws-Film`]);
  expect(sections[2].textContent).toContain('Nothing is shared with you yet');
  expect(sections[3].textContent).toContain('Asleep, with 2 waiting on you, 3 new');
  expect(sections[3].querySelector('button')!.textContent).toBe('Open Acorn');
  // What is going on in a project is asked of the open space's server alone.
  expect(asked.filter((c) => c.home === 'studio')).toEqual([]);
});
