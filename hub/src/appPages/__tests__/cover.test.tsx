// @vitest-environment happy-dom
// What stands over an app: what it has to say now, its tabs in the address, and its menu. And how it is known in a list.
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { getFunctionName } from 'convex/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { UiPageSpecV1 } from '@/components/intelligent-ui';
import { WorkspaceContext, type WorkspaceData } from '@/shell/workspace';
import { forgetMissing } from '../missing';
import type { AskArgs } from '../live';

type Answer = { value?: unknown; error?: Error };
const answers = new Map<string, Answer>();
const mutations = new Map<string, ReturnType<typeof vi.fn>>();
const listeners = new Set<() => void>();
const keyOf = (name: string, args: unknown) => `${name}|${JSON.stringify(args)}`;
let core: ((args: AskArgs) => unknown) | undefined;
let held: { key: string; value: unknown } | undefined;
const client = {
  subscribe: (_name: string, _args: unknown, changed: () => void) => {
    listeners.add(changed);
    return () => listeners.delete(changed);
  },
  current: (name: string, args: unknown) => {
    const key = keyOf(name, args);
    if (name === 'uiData:ask') {
      if (!core) return { value: undefined, error: null, loaded: false };
      if (held?.key !== key) held = { key, value: core(args as AskArgs) };
      return { value: held.value, error: null, loaded: true };
    }
    if (!answers.has(key)) answers.set(key, { error: new Error(`Could not find public function for '${name}'`) });
    const got = answers.get(key)!;
    return { value: got.value, error: got.error ?? null, loaded: true };
  },
};
vi.mock('convex/react', () => ({
  useConvex: () => client,
  useAction: () => async () => ({}),
  useQuery: (ref: unknown, args: unknown) => (args === 'skip' ? undefined : answers.get(keyOf(getFunctionName(ref as never), args))?.value),
  useMutation: (ref: unknown) => {
    const name = getFunctionName(ref as never);
    if (!mutations.has(name)) mutations.set(name, vi.fn(async () => ({})));
    return mutations.get(name);
  },
}));
// The print behind it is the world's own.
vi.mock('@/world/useScene', () => ({ useScene: () => {} }));

const { coreAnswers } = await import('./coreAnswers');
const { AppCover, tabsIn } = await import('../AppCover');
const { coverTabs, openTab } = await import('../tabs');
const { lookOf } = await import('../look');

const tab = (id: string, label: string) => ({ id, label, children: [{ type: 'kpi_card' as const, id: `k_${id}`, title: label, databaseId: 'db1', aggregation: 'count' as const, format: 'number' as const }] });
const spec = {
  specVersion: 1,
  id: 'nights',
  title: 'Nights',
  description: 'How you sleep.',
  cover: { colour: '#ff6a55', drawing: 'moon', says: [{ say: '{n} nights', line: 'Slept well.' }], figures: [{ name: 'n', databaseId: 'db1', aggregation: 'count' }] },
  root: { type: 'tabs', id: 'root', tabs: [tab('today', 'Today'), tab('year', 'The year')] },
} as UiPageSpecV1;
const page = (over: object = {}) => ({ _id: 'page1', workspaceId: 'w1', projectId: 'p1', title: 'Nights', version: 4, spec, widgets: [], bindings: [{ path: 'x', databaseId: 'db1', databaseName: 'Sleep', status: 'ok', write: false }], canEdit: true, ...over });
const nights = (n: number) => coreAnswers([{ id: 'db1', name: 'Sleep', properties: [{ id: 'title', name: 'Night', type: 'title' }], rows: Array.from({ length: n }, (_, i) => ({ id: `r${i}`, values: {} })) }]);
const workspace = {
  workspace: { _id: 'w1', name: 'Home' },
  me: { role: 'member' },
  perms: { docs: 'edit', agents: 'none' },
  projects: [{ project: { _id: 'p1', name: 'Life', color: '#5b6cff' }, perms: { docs: 'edit', agents: 'none' } }],
  folders: [],
} as unknown as WorkspaceData;

let root: Root;
let host: HTMLDivElement;
const at = { path: '' };
function Where() {
  const { pathname, search } = useLocation();
  useEffect(() => void (at.path = pathname + search), [pathname, search]);
  return null;
}
beforeEach(() => {
  forgetMissing();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  answers.clear();
  mutations.clear();
  held = undefined;
  core = nights(3);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
async function open(found: Answer, path = '/w/w1/p/p1/apps/page1') {
  answers.set(keyOf('uiPages:get', { pageId: 'page1' }), found);
  await act(async () =>
    root.render(
      <WorkspaceContext value={workspace}>
        <MemoryRouter initialEntries={[path]}>
          <Where />
          <AppCover pageId="page1" projectId="p1" />
        </MemoryRouter>
      </WorkspaceContext>,
    ),
  );
}
const heading = () => host.querySelector('h1');
const tabs = () => [...host.querySelectorAll<HTMLAnchorElement>('[data-fold="tabs"] a')];
async function menu(label: string) {
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="More"]')!.click());
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === label);
  if (item) await act(async () => item.click());
  return item;
}

describe('the cover of an app', () => {
  test('says what its data comes to now, and is still named by the app', async () => {
    await open({ value: page() });
    expect(heading()!.textContent).toContain('3 nights');
    expect(heading()!.getAttribute('aria-label') ?? heading()!.textContent).toContain('Nights');
    expect(host.querySelector('.cover-line')!.textContent).toBe('Slept well.');
    core = nights(4);
    held = undefined;
    await act(async () => listeners.forEach((l) => l()));
    expect(heading()!.textContent).toContain('4 nights');
  });

  test('says nothing yet while it is being worked out, and goes by its name when it has nothing to say', async () => {
    core = undefined;
    await open({ value: page() });
    expect(heading()!.textContent).not.toMatch(/nights/i);
    await open({ value: page({ spec: { ...spec, cover: undefined } }) });
    expect(heading()!.textContent).toContain('Nights');
    expect(host.querySelector('.cover-line')!.textContent).toBe('How you sleep.');
  });

  test('an app that is not there says so, with the way back to the others and nothing to press', async () => {
    await open({ value: null });
    expect(heading()!.textContent).toContain('This app is not here');
    expect(host.querySelector('a[aria-label="Apps"]')!.getAttribute('href')).toBe('/w/w1/p/p1/apps');
    expect(host.querySelector('button')).toBeNull();
  });

  test('its tabs are links, the address says which is open, and the keys 1 to 9 open them', async () => {
    await open({ value: page() });
    expect(tabs().map((t) => [t.textContent, t.getAttribute('aria-current')])).toEqual([['Today', 'page'], ['The year', null]]);
    await act(async () => tabs()[1].click());
    expect(at.path).toBe('/w/w1/p/p1/apps/page1?tab=year');
    expect(tabs().map((t) => t.getAttribute('aria-current'))).toEqual([null, 'page']);
    await act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true })));
    expect(at.path).toBe('/w/w1/p/p1/apps/page1?tab=today');
  });

  test('pinning and renaming save at the live version', async () => {
    await open({ value: page() });
    await menu('Pin');
    expect(mutations.get('uiPages:update')).toHaveBeenCalledWith({ pageId: 'page1', expectedVersion: 4, pinned: true });
    await menu('Rename');
    const field = await vi.waitUntil(() => document.querySelector<HTMLInputElement>('#name-dialog'));
    expect(field.value).toBe('Nights');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Sleep');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Rename')!.click());
    expect(mutations.get('uiPages:update')).toHaveBeenLastCalledWith({ pageId: 'page1', expectedVersion: 4, title: 'Sleep' });
  });

  test('a reader opens its table and copies its link, and cannot change it', async () => {
    await open({ value: page({ canEdit: false }) });
    expect(await menu('Open Sleep')).toBeTruthy();
    expect(at.path).toBe('/w/w1/p/p1/databases/db1');
    await open({ value: page({ canEdit: false }) });
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="More"]')!.click());
    expect([...document.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent)).toEqual(['Open Sleep', 'Copy link']);
  });
});

describe('its tabs', () => {
  test('stand on the cover only when they are all there is of the app', () => {
    expect(coverTabs(spec)?.tabs.map((t) => t.id)).toEqual(['today', 'year']);
    expect(coverTabs({ ...spec, root: { type: 'stack', id: 's', children: [spec.root] } })?.id).toBe('root');
    const more = { type: 'kpi_card', id: 'k', title: 'K', databaseId: 'db1', aggregation: 'count', format: 'number' } as const;
    expect(coverTabs({ ...spec, root: { type: 'stack', id: 's', children: [spec.root, more] } })).toBeUndefined();
    expect(coverTabs({ ...spec, root: { type: 'tabs', id: 'one', tabs: [tab('a', 'A')] } })).toBeUndefined();
    expect(coverTabs(undefined)).toBeUndefined();
  });

  test('an address that names no tab of it opens the first', () => {
    const all = coverTabs(spec);
    expect(openTab(all, new URLSearchParams('tab=year'))).toBe('year');
    expect(openTab(all, new URLSearchParams('tab=gone'))).toBe('today');
    expect(openTab(undefined, new URLSearchParams('tab=year'))).toBeUndefined();
  });

  test('there is always room for one', () => {
    const long = 'Everything there is to know about it';
    expect(tabsIn(['Today', 'Trends', 'Food'], 760)).toBe(3);
    expect(tabsIn(['Today', 'Trends', long], 300)).toBe(2);
    expect(tabsIn([long, 'Food'], 40)).toBe(1);
    expect(tabsIn([], 760)).toBe(0);
  });
});

describe('how an app is known', () => {
  test('by its cover, and without one by the first letter of its name in the colour of its project', () => {
    expect(lookOf('Nights', spec.cover, '#5b6cff')).toMatchObject({ colour: '#ff6a55', drawing: 'moon' });
    expect(lookOf('Nights', undefined, '#5b6cff')).toMatchObject({ colour: '#5b6cff', drawing: 'N' });
    expect(lookOf('Nights')).toMatchObject({ colour: null, drawing: 'N' });
    expect(lookOf('', undefined)).toMatchObject({ drawing: 'mark' });
    // A stored spec is not to be trusted with a style.
    expect(lookOf('Nights', { colour: 'red;}', drawing: 'moon' }, '#5b6cff').colour).toBe('#5b6cff');
  });
});
