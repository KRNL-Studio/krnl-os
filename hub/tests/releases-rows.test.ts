// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(),
  useAction: () => vi.fn(),
  useQuery: () => undefined,
  usePaginatedQuery: () => ({ results: [], status: 'Exhausted', loadMore: vi.fn() }),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('../src/shell/workspace', () => ({ useWorkspace: () => ({ workspace: { _id: 'w' }, projects: [] }) }));

const { ReleaseRow, DeliveryRow, EntryRow } = await import('../src/releases/ReleasesPage');
const { StaleRow } = await import('../src/productDocs/ProductDocsPage');
const { List } = await import('../src/components/ui/list-row');
type M = typeof import('../src/releases/model');
type Release = import('../src/releases/model').Release;
type Delivery = import('../src/releases/model').Delivery;
type Entry = import('../src/releases/model').Entry;
type WhatChanged = ReturnType<M['useWhatChanged']>;
type StaleRecord = import('../src/productDocs/model').StaleRecord;

const NOW = Date.UTC(2026, 11, 5, 12);
const release = { id: 'r1', title: 'December update', version: '2.4', kind: 'feature', state: 'approved', revision: 2, approvedRevision: 2, updatedAt: NOW } as Release;
const wc = (role: string, extra: Record<string, unknown> = {}) =>
  ({
    status: { role },
    busy: false,
    href: (path: string) => `/w/w/p/p/releases${path}`,
    snapshot: { releases: [release], deliveries: [], destinations: [{ id: 'd1', kind: 'slack', name: 'Slack #launches' }], entries: [] },
    ...extra,
  }) as unknown as WhatChanged;

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

const draw = (row: ReactElement, list: Record<string, unknown> = {}) => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() =>
    root!.render(
      createElement(
        MemoryRouter,
        null,
        createElement(List, { 'aria-label': 'Rows', 'density': 'two-line', 'columns': ['64px'], 'trailingColumns': ['96px', '64px'], ...list }, [row]),
      ),
    ),
  );
  return host;
};

test('an approved release waits on a publisher and on nobody else', () => {
  let host = draw(createElement(ReleaseRow, { key: 'r', release, wc: wc('publisher') }));
  expect(host.textContent).toContain('2.4');
  expect(host.textContent).toContain('Revision 2');
  expect(host.querySelector('[data-slot=waiting-dot]')).not.toBeNull();
  expect(host.querySelector('a')?.getAttribute('href')).toBe('/w/w/p/p/releases/r1');
  act(() => root?.unmount());
  host = draw(createElement(ReleaseRow, { key: 'r', release, wc: wc('editor') }));
  expect(host.querySelector('[data-slot=waiting-dot]')).toBeNull();
});

test('a failed delivery offers Retry to a publisher, and calls it', () => {
  const attempt = vi.fn();
  const d = { id: 'x', releaseId: 'r1', destinationId: 'd1', revision: 2, state: 'failed', updatedAt: NOW, remoteUrl: null, error: 'Channel archived' } as Delivery;
  let host = draw(createElement(DeliveryRow, { key: 'd', delivery: d, wc: wc('publisher'), attempt }));
  expect(host.textContent).toContain('Slack #launches');
  expect(host.textContent).toContain('December update, revision 2 · Channel archived');
  expect(host.querySelector('[data-slot=waiting-dot]')).not.toBeNull();
  const retry = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Retry');
  act(() => retry!.click());
  expect(attempt).toHaveBeenCalledWith('delivery.retry', { id: 'x' }, expect.any(String));
  act(() => root?.unmount());
  host = draw(createElement(DeliveryRow, { key: 'd', delivery: d, wc: wc('editor'), attempt }));
  expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Retry')).toBe(false);
  expect(host.querySelector('[data-slot=waiting-dot]')).toBeNull();
});

test('a log entry names its author and type, can be picked until released, and says it is private', () => {
  const e = { id: 'e', title: 'Faster search', body: 'Indexes now\nmore', kind: 'internal', state: 'captured', sources: [], createdAt: NOW, occurredAt: NOW, author: { type: 'person', name: 'Asha' } } as Entry;
  let host = draw(createElement(EntryRow, { key: 'e', entry: e, wc: wc('editor'), fresh: true, chosen: false, canEdit: true, toggle: vi.fn() }));
  expect(host.textContent).toContain('Asha · Indexes now');
  expect(host.textContent).not.toContain('more');
  expect(host.querySelector('[aria-label=Private]')).not.toBeNull();
  expect(host.querySelector('[data-slot=row-check]')).not.toBeNull();
  act(() => root?.unmount());
  host = draw(createElement(EntryRow, { key: 'e', entry: { ...e, state: 'released', releaseId: 'r1' }, wc: wc('editor'), fresh: false, chosen: false, canEdit: true, toggle: vi.fn() }));
  expect(host.querySelector('[data-slot=row-check]')).toBeNull();
  expect(host.textContent).toContain('In December update');
});

test('every log row keeps the checkbox room and the menu slot, so the columns line up', () => {
  const e = { id: 'e', title: 'Faster search', body: '', kind: 'fix', state: 'released', releaseId: 'r1', sources: [], createdAt: NOW, occurredAt: NOW } as Entry;
  // The log list reserves the checkbox room for an editor, so a released row that cannot be picked keeps its place.
  const inLog = (canEdit: boolean, entry: Entry) =>
    draw(createElement(EntryRow, { key: 'e', entry, wc: wc(canEdit ? 'editor' : 'viewer'), fresh: false, chosen: false, canEdit, toggle: vi.fn() }), { reserve: { check: canEdit } });
  let host = inLog(true, e);
  expect(host.querySelector('[data-slot=row-check]')).toBeNull();
  expect(host.querySelector('[data-slot=row-check-space]')).not.toBeNull();
  expect(host.querySelector('[data-slot=row-menu]')).not.toBeNull();
  act(() => root?.unmount());
  // A viewer picks nothing, so no row needs the room.
  host = inLog(false, { ...e, releaseId: undefined });
  expect(host.querySelector('[data-slot=row-check-space]')).toBeNull();
  expect(host.querySelector('[data-slot=row-menu]')).not.toBeNull();
});

test('a delivery with nothing to do still has its action column', () => {
  const d = { id: 'y', releaseId: 'r1', destinationId: 'd1', revision: 2, state: 'published', updatedAt: NOW, remoteUrl: null, error: null } as Delivery;
  const host = draw(createElement(DeliveryRow, { key: 'd', delivery: d, wc: wc('publisher'), attempt: vi.fn() }));
  expect(host.querySelectorAll('[data-slot=row-trailing-cell]')).toHaveLength(3);
  expect(host.querySelector('[data-slot=row-persistent]')).toBeNull();
});

test('a stale doc shows its status, reasons and issue, and nothing waits', () => {
  const r = { id: 's', docTitle: 'Privacy policy', status: 'in_review', reasons: ['Retention changed'], tier: 'legal', openedAt: NOW - 3_600_000, url: 'https://docs.example.com/r/s', issue: { key: 'KOB-9', url: 'https://elsewhere.example.com/i/9' } } as unknown as StaleRecord;
  const host = draw(createElement(StaleRow, { key: 's', record: r }));
  expect(host.textContent).toContain('Privacy policy');
  expect(host.textContent).toContain('Retention changed');
  expect(host.textContent).toContain('KOB-9');
  expect(host.textContent).toContain('Legal');
  expect(host.querySelector('[aria-label="Fix in review"]')).not.toBeNull();
  expect(host.querySelector('[data-slot=waiting-dot]')).toBeNull();
});
