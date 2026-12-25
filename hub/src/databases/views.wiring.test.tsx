// @vitest-environment happy-dom
// The page draws what the pure modules decide. A board with nothing to group by shows its one line and action
// (noGroupProperty), and a timeline bar out of view gets its edge chip (barEdge), whose click hands the focus to a
// control of the bar that is shown. On a phone the bar's move handle is hidden, so the focus used to fall to the
// page. A scroll draws the timeline again only when what it shows changes; it used to redraw every 8 px.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { DatabaseRow, Property, ViewConfig } from '../../shared/databases';
import type { Id } from '../../shared/api';
import { answerOf } from '../backend/answer';
import type { ViewProps } from './Views';

const renders = vi.hoisted(() => ({ timeline: 0 }));
const pages = vi.hoisted((): Record<string, unknown> => ({}));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (options: { count: number; horizontal?: boolean }) => {
    if (!options.horizontal) renders.timeline++;
    const items = Array.from({ length: options.count }, (_, index) => ({
      index,
      key: index,
      size: 44,
      start: 40 + index * 44,
    }));
    return { getVirtualItems: () => items, getTotalSize: () => 40 + items.length * 44, containerRef: () => {}, measureElement: () => {} };
  },
}));
vi.mock('./useRows', () => ({
  useRows: () => ({ rows: [], metadata: { total: 0 }, offset: 0, hasMore: false, loading: false }),
}));
vi.mock('./Cell', () => ({ Cell: () => null }));
vi.mock('convex/react', () => ({
  useQuery: (_: unknown, args: 'skip' | { docId?: string }) => (args === 'skip' ? undefined : pages[args.docId ?? '']),
  useMutation: () => vi.fn(),
  useConvex: () => ({ query: async () => ({}) }),
}));

const { OtherViews } = await import('./Views');

let root: Root;
let host: HTMLDivElement;
let style: HTMLStyleElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // The viewport is 900 px wide, and the scroller is too.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly resize: (entries: { contentRect: { width: number } }[]) => void) {}
      observe() {
        this.resize([{ contentRect: { width: 900 } }]);
      }
      disconnect() {}
    },
  );
  // The real stylesheet, so a control the phone hides is hidden here too.
  style = document.head.appendChild(document.createElement('style'));
  style.textContent = readFileSync(path.join(__dirname, 'databases.css'), 'utf8');
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  renders.timeline = 0;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  style.remove();
  viewport(1024);
  vi.unstubAllGlobals();
});

/** happy-dom's viewport, which the stylesheet's media queries read. */
const viewport = (width: number) =>
  (
    window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }
  ).happyDOM.setViewport({ width, height: 800 });

const title: Property = { id: 'title', name: 'Name', type: 'title' };
const start: Property = { id: 'start', name: 'Start', type: 'date' };
const status: Property = {
  id: 'status',
  name: 'Status',
  type: 'status',
  settings: { options: [{ id: 'todo', name: 'Todo', color: '#6b7280', group: 'todo' }] },
};

const row = (id: string, name: string, day?: string) =>
  ({
    _id: id,
    _creationTime: 0,
    databaseId: 'database',
    workspaceId: 'workspace',
    values: { title: name, ...(day ? { start: { start: day } } : {}) },
    searchText: name,
    order: 0,
    createdBy: 'person',
    editedBy: 'person',
    editedAt: 0,
    archived: false,
    sequence: 0,
  }) as unknown as DatabaseRow;

function props(type: ViewProps['type'], config: ViewConfig, rows: DatabaseRow[], allProperties: Property[]): ViewProps {
  return {
    type,
    rows,
    properties: [title],
    allProperties,
    config,
    metadata: { total: rows.length, groups: [], aggregates: {} } as unknown as ViewProps['metadata'],
    members: [],
    editable: true,
    request: {},
    databaseId: 'database' as Id<'databases'>,
    // The window runs from 1 January 2025. Weeks are 20 px a day, so the timeline opens scrolled to 2026 (7100 px).
    anchor: '2026-01-01',
    setAnchor: vi.fn(),
    change: vi.fn(),
    edit: vi.fn(),
    open: vi.fn(),
  };
}

async function render(view: ViewProps) {
  await act(async () => root.render(<OtherViews {...view} />));
}

test('a board with nothing to group by shows the line and the action to group it', async () => {
  const change = vi.fn();
  await render({ ...props('board', {}, [row('a', 'Alpha')], [title, status]), change });
  expect(host.textContent).toContain('Choose a status, select or person property to make the board’s columns');
  const action = [...host.querySelectorAll('a, button')].find((el) => el.textContent?.includes('Group by Status'));
  expect(action).toBeTruthy();
  await act(async () => (action as HTMLElement).click());
  expect(change).toHaveBeenCalledWith({ groupBy: 'status' });
});

// A count of the rows that happen to be loaded reads as the count of all of them.
const staged = [{ ...row('a', 'Alpha', '2026-01-05') }, { ...row('b', 'Beta', '2026-01-06') }].map((r) => ({ ...r, values: { ...r.values, status: 'todo', lane: 'x' } })) as DatabaseRow[];
const lane: Property = { id: 'lane', name: 'Lane', type: 'select', settings: { options: [{ ...status.settings!.options![0], id: 'x', name: 'Hall' }] } };
const more = { hasMore: true, offset: 0 };
const last = { hasMore: false, offset: 900 };

test.each([
  ['more to load', more],
  ['the first ones let go again', last],
])('a calendar with %s says how many it shows, and gives no count per status', async (_, part) => {
  const loadMore = vi.fn();
  const view = { ...props('calendar', {}, staged, [title, start, status]), ...part, loadMore };
  await render({ ...view, metadata: { ...view.metadata, total: 1130 } });
  expect(host.textContent).toContain('Showing 2 of 1,130 rows');
  expect(host.querySelector('.db-calendar-legend')!.textContent).toBe('Todo');
  const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Load more');
  expect(!!button).toBe(part.hasMore);
  await act(async () => button?.click());
  expect(loadMore).toHaveBeenCalledTimes(part.hasMore ? 1 : 0);
  // The next rows are asked for: until they come, no more are known to follow, and not all are here.
  await render({ ...view, hasMore: false, loading: true, metadata: { ...view.metadata, total: 1130 } });
  expect(host.textContent).toContain('Showing 2 of 1,130 rows');
  expect(host.querySelector('.db-calendar-legend')!.textContent).toBe('Todo');
});

test('a gallery card with no picture of its own shows the first one on its page', async () => {
  const photo: Property = { id: 'photo', name: 'Photo', type: 'files' };
  // As the core sends it. The client keeps the first picture and not the page.
  const picture = (name: string) => ({ type: 'image', props: { url: `https://pictures.test/${name}.png` }, children: [] });
  const words = { type: 'paragraph', content: [{ type: 'text', text: 'By the river.', styles: {} }], children: [] };
  pages.hall = answerOf('docs:get', { doc: { blocks: [words, picture('hall'), picture('door')] } }).value;
  await render(props('gallery', { settings: { coverProperty: 'photo' } }, [{ ...row('a', 'Alpha'), pageId: 'hall' }], [title, photo]));
  expect(host.querySelector('article img')!.getAttribute('src')).toBe('https://pictures.test/hall.png');
});

test('a calendar with all its rows counts them by status and says nothing more', async () => {
  await render({ ...props('calendar', {}, staged, [title, start, status]), hasMore: false, offset: 0 });
  expect(host.textContent).not.toContain('Showing');
  expect(host.querySelector('.db-calendar-legend')!.textContent).toBe('Todo2');
});

test('a board with swimlanes counts a cell only when all the rows are here', async () => {
  const view = props('board', { groupBy: 'status', settings: { swimlane: 'lane' } }, staged, [title, status, lane]);
  const count = () => host.querySelector('.db-board-column [aria-expanded]')!.textContent;
  await render({ ...view, ...more });
  expect(count()).toBe('Todo');
  await render({ ...view, hasMore: false, offset: 0 });
  expect(count()).toBe('Todo2');
});

// Scrolled to 7110 px, the dates in view run from the pane's edge at 7278 px to 8010 px. Alpha's bar, on the
// anchor's day, is at 7468 px and in view. Beta's, five months on, is at 10488 px, past the right edge.
const dated = () => [row('a', 'Alpha', '2026-01-01'), row('b', 'Beta', '2026-06-01')];
const AT = 7110;

function scroller() {
  const element = host.querySelector<HTMLElement>('.db-timeline-scroll')!;
  return async (left: number) => {
    // Writable, as a real scroller's is: the chip's glide sets scrollLeft from a timer once the test has moved on.
    Object.defineProperty(element, 'scrollLeft', { value: left, writable: true, configurable: true });
    await act(async () => element.dispatchEvent(new Event('scroll')));
  };
}

test('a timeline bar out of view has a chip at that edge, which hands the focus to the bar', async () => {
  await render(props('timeline', { settings: { dateProperty: 'start' } }, dated(), [title, start]));
  await scroller()(AT);
  expect(host.querySelector('[aria-label="Scroll to Alpha"]')).toBeNull();
  const chip = host.querySelector<HTMLElement>('[aria-label="Scroll to Beta"]');
  expect(chip?.dataset.side).toBe('after');
  await act(async () => chip!.click());
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Move Beta');
});

test('on a phone the chip hands the focus to the bar’s open button, as its move handle is hidden', async () => {
  viewport(390);
  await render(props('timeline', { settings: { dateProperty: 'start' } }, dated(), [title, start]));
  await scroller()(AT);
  const chip = host.querySelector<HTMLElement>('[aria-label="Scroll to Beta"]');
  await act(async () => chip!.click());
  expect(document.activeElement?.classList.contains('db-timeline-phone')).toBe(true);
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Open Beta');
});

test('a scroll draws the timeline again only when what it shows changes', async () => {
  await render(props('timeline', { settings: { dateProperty: 'start' } }, dated(), [title, start]));
  const scroll = scroller();
  await scroll(AT);
  const before = renders.timeline;
  // A pixel, then eight: the same ticks show (a week's tick is 140 px on) and no chip comes or goes.
  await scroll(AT + 1);
  await scroll(AT + 9);
  expect(renders.timeline).toBe(before);
  // Far enough that Alpha's bar leaves on the left: its chip comes.
  await scroll(AT + 300);
  expect(renders.timeline).toBeGreaterThan(before);
  expect(host.querySelector<HTMLElement>('[aria-label="Scroll to Alpha"]')?.dataset.side).toBe('before');
});

// A scroll that changes nothing shown leaves the drawn position a few pixels behind. A row that comes in then must
// still be drawn where the timeline really is. Gamma's bar (one day, drawn 96 px wide) runs from 7248 to 7344 px. At
// 7110 the dates start at 7278, so 66 px of it show and it needs no chip; at 7129 they start at 7297 and only 47 px
// show, under the 48 a bar needs, so its chip shows at the left edge. No tick or other chip changes on the way.
test('a row that changes after a small scroll is drawn at the real scroll position', async () => {
  const rows = dated();
  await render(props('timeline', { settings: { dateProperty: 'start' } }, rows, [title, start]));
  const scroll = scroller();
  await scroll(AT);
  await scroll(AT + 19);
  const gamma = row('c', 'Gamma', '2025-12-21');
  await render(props('timeline', { settings: { dateProperty: 'start' } }, [...rows, gamma], [title, start]));
  expect(host.querySelector<HTMLElement>('[aria-label="Scroll to Gamma"]')?.dataset.side).toBe('before');
});
