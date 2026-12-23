// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { DatabaseRow, Property, ViewResult } from '../shared/databases';

// How much of a table is drawn as a person scrolls it and steps from cell to cell. The whole grid was drawn for every eight rows
// that went by: its header, its icons, its tick boxes and all the rows near the screen. This counts work, not time.
const drawn = vi.hoisted(() => ({ headers: 0, rows: [] as string[], paints: 0, measured: 0 }));
vi.mock('../src/databases/PropertyIcon', () => ({ PropertyIcon: () => (drawn.headers++, null) }));
vi.mock('../src/databases/Cell', () => ({ Cell: () => null }));
vi.mock('../src/databases/Subitems', () => ({ SubitemToggle: () => null, RowMenu: () => null }));
vi.mock('../src/databases/BulkActions', () => ({ BulkBar: () => null }));
vi.mock('../src/backend/react', () => ({ useMutation: () => vi.fn() }));
// Each row has one link, so a link that is drawn is a row that is drawn.
vi.mock('react-router', () => ({
  useNavigate: () => vi.fn(),
  Link: ({ to }: { to: string }) => (drawn.rows.push(to), null),
}));
const { TableGrid } = await import('../src/databases/TableGrid');
const { ROW_HEIGHT } = await import('../src/databases/rowLayout');

const ROWS = 200;
const properties = [
  { id: 'name', name: 'Name', type: 'title' },
  { id: 'job', name: 'Job', type: 'relation' },
  { id: 'stage', name: 'Stage', type: 'select', settings: { options: [{ id: 'on', name: 'On hold' }] } },
  { id: 'cost', name: 'Cost', type: 'number' },
] as Property[];
const rows = Array.from({ length: ROWS }, (_, i) => ({
  _id: `r${i}`,
  _creationTime: i,
  values: { name: `Row ${i}`, stage: 'on', cost: i },
  relations: { job: { rows: [{ id: `j${i}`, title: `Job ${i}`, href: `r${i}` }], hidden: 0 } },
})) as unknown as DatabaseRow[];
const metadata = {
  total: 900,
  groups: [],
  groupsTotal: 0,
  groupsTruncated: false,
  aggregates: {},
} as unknown as ViewResult;

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
const loadMore = vi.fn();

/** The grid as its page gives it: the same rows, and new functions each time. */
const members: never[] = [];
const config = {};
const show = (list: DatabaseRow[]) =>
  root.render(
    createElement(TableGrid, {
      rows: list,
      properties,
      metadata,
      config,
      members,
      loadMore,
      offset: 0,
      editable: true,
      loading: false,
      hasMore: true,
      edit: () => {},
      paste: () => {},
      open: () => {},
      configure: () => {},
      onAddProperty: () => {},
    }),
  );

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(document, 'fonts', {
    value: Object.assign(new EventTarget(), { ready: Promise.resolve() }),
    configurable: true,
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly resize: (entries: never[]) => void) {}
      observe() {
        this.resize([]);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'Path2D',
    class {
      moveTo() {}
      arc() {}
    },
  );
  const calls: Record<string, unknown> = {
    measureText: (text: string) => (drawn.measured++, { width: text.length * 7 }),
    // Every paint starts by clearing the canvas, and nothing else does.
    clearRect: () => drawn.paints++,
  };
  const context = new Proxy({}, { get: (_, name: string) => calls[name] ?? (() => undefined), set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as CanvasRenderingContext2D);
  // Ten rows show, under a header of no height.
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.getAttribute('role') === 'treegrid' ? ROW_HEIGHT * 10 : 0;
  });
  for (const side of ['clientWidth', 'offsetWidth'] as const)
    vi.spyOn(HTMLElement.prototype, side, 'get').mockReturnValue(900);
  loadMore.mockClear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => show(rows));
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(document, 'fonts');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** What `run` draws: how many of the header's columns, which rows, how often the canvas is painted and how many texts are measured. */
async function drawnBy(run: () => void) {
  Object.assign(drawn, { headers: 0, rows: [], paints: 0, measured: 0 });
  await act(async () => run());
  return { ...drawn };
}
const grid = () => host.querySelector<HTMLElement>('[role=treegrid]')!;
const scrollTo = (row: number) => {
  grid().scrollTop = row * ROW_HEIGHT;
  grid().dispatchEvent(new Event('scroll'));
};
const press = (key: string) =>
  grid().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const spoken = () =>
  [...host.querySelectorAll('[role=row][aria-rowindex]')].map((r) => Number(r.getAttribute('aria-rowindex')) - 2);
const upTo = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `r${from + i}`);

test('scrolling draws the rows that come near the screen, and nothing else', async () => {
  const before = spoken();
  expect(before[0]).toBe(0);
  const last = before[before.length - 1] + 1;
  const { headers, rows } = await drawnBy(() => scrollTo(8));
  expect(rows).toEqual(upTo(last, last + 8));
  expect(headers).toBe(0);
  // What a screen reader hears has moved on with it.
  expect(spoken()).toContain(last + 7);
});

test('a paint measures only words it has not measured before', async () => {
  const there = await drawnBy(() => scrollTo(20));
  expect(there.paints).toBe(1);
  expect(there.measured).toBeGreaterThan(0);
  const back = await drawnBy(() => scrollTo(0));
  expect(back.paints).toBe(1);
  expect(back.measured).toBe(0);
});

test('words are measured again once a font has come in', async () => {
  const { paints, measured } = await drawnBy(() => document.fonts.dispatchEvent(new Event('loadingdone')));
  expect(paints).toBe(1);
  expect(measured).toBeGreaterThan(0);
});

test('a step that scrolls is painted once, and not again when the browser says it scrolled', async () => {
  let last = await drawnBy(() => press('ArrowDown'));
  for (let i = 0; i < 12; i++) last = await drawnBy(() => press('ArrowDown'));
  expect(grid().scrollTop).toBeGreaterThan(0);
  expect(last.paints).toBe(1);
  expect((await drawnBy(() => grid().dispatchEvent(new Event('scroll')))).paints).toBe(0);
});

test('another page of rows draws neither the header nor the rows on the screen', async () => {
  const more = Array.from({ length: 5 }, (_, i) => ({ ...rows[i], _id: `n${i}`, values: { name: `New ${i}` } }));
  const { headers, rows: again, measured } = await drawnBy(() => show([...rows, ...more]));
  expect(headers).toBe(0);
  expect(again).toEqual([]);
  // The titles of the new rows, and nothing of the two hundred that were there.
  expect(measured).toBe(5);
});

test('a step from cell to cell draws the two rows it goes between, and not the header', async () => {
  await drawnBy(() => press('ArrowDown'));
  await drawnBy(() => press('ArrowDown'));
  const { headers, rows, paints, measured } = await drawnBy(() => press('ArrowDown'));
  expect([...new Set(rows)].sort()).toEqual(['r1', 'r2']);
  expect({ headers, paints, measured }).toEqual({ headers: 0, paints: 1, measured: 0 });
  expect(host.querySelector('[data-cell]')?.getAttribute('data-cell')).toBe('2:0');
  expect(grid().getAttribute('aria-activedescendant')).toContain('-r2-name');
});

test('the active cell goes when it is scrolled away, and is there again after', async () => {
  await drawnBy(() => press('ArrowDown'));
  await drawnBy(() => scrollTo(60));
  expect(host.querySelector('[data-cell]')).toBeNull();
  expect(grid().getAttribute('aria-activedescendant')).toBeNull();
  await drawnBy(() => scrollTo(0));
  expect(host.querySelector('[data-cell]')?.getAttribute('data-cell')).toBe('0:0');
  expect(grid().getAttribute('aria-activedescendant')).toContain('-r0-name');
});

test('more rows are asked for near the end, and not before', async () => {
  await drawnBy(() => scrollTo(100));
  expect(loadMore).not.toHaveBeenCalled();
  await drawnBy(() => scrollTo(ROWS - 45));
  expect(loadMore).toHaveBeenCalled();
});
