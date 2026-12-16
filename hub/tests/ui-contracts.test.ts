// @vitest-environment happy-dom
// The wave 2.0 contracts (docs/design/kernel-ui-spec.md 3 and 8): every name the screen agents import exists, renders,
// and keeps the rules its props promise. Wave 2 owners replace the plain fallbacks and extend these tests.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { looksLikeId } from '../src/lib/ids';
import { AVOIDED, deltaE, markColour, MIN_DISTANCE, PROJECT_COLOURS } from '../src/shell/projectColour';
import { keyLabel, SHORTCUT_GROUPS, SHORTCUTS } from '../src/lib/shortcuts';
import { QueryState, SKELETON_DELAY_MS } from '../src/shell/QueryState';
import { Empty } from '../src/components/ui/empty';
import { List, ListGroup, ListRow } from '../src/components/ui/list-row';
import { ListSkeleton, PageSkeleton, barWidth } from '../src/components/ui/skeleton';
import { chipValue, FilterChip } from '../src/components/ui/filter-chip';
import { SegmentedControl } from '../src/components/ui/segmented';
import { localityOf } from '../src/shell/locality';
import { readTexture, TEXTURE_KEY, writeTexture } from '../src/lib/texture';
import { notFoundLine } from '../src/shell/NotFound';
import { AgentGlyph } from '../src/components/texture/AgentGlyph';
import { TextureField } from '../src/components/texture/TextureField';
import { ContextMenu, isMenuItem } from '../src/components/ui/context-menu';
// @ts-expect-error: a plain .mjs script with no types
import { ALLOWED, analyse, boxesIn, main as hueBudget, overBudget, pictures } from '../scripts/hue-budget.mjs';

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const render = (el: React.ReactElement) => act(() => root.render(h(MemoryRouter, null, el)));

describe('looksLikeId', () => {
  test('takes 32 characters of Convex base32 and nothing else', () => {
    expect(looksLikeId('jd7f3g2k9m4n5p6q8r0s1t2v3w4x5y6z')).toBe(true);
    expect(looksLikeId('jd7f3g2k9m4n5p6q8r0s1t2v3w4x5y6')).toBe(false);
    // i, l, o and u are not in the alphabet, and neither are capitals.
    expect(looksLikeId('jd7f3g2k9m4n5p6q8r0s1t2v3w4x5y6i')).toBe(false);
    expect(looksLikeId('JD7F3G2K9M4N5P6Q8R0S1T2V3W4X5Y6Z')).toBe(false);
    expect(looksLikeId('not-an-id')).toBe(false);
    expect(looksLikeId(undefined)).toBe(false);
  });
});

describe('markColour', () => {
  test('every picker colour and every mapped colour keeps clear of orange and red', () => {
    for (const c of PROJECT_COLOURS) for (const a of AVOIDED) expect(deltaE(c, a)).toBeGreaterThanOrEqual(MIN_DISTANCE);
    for (const stored of ['#b45309', '#be123c', '#9f1239', '#ea4711', '#d4420e', '#f97316', '#dc2626', '#ef4444'])
      for (const a of AVOIDED) expect(deltaE(markColour(stored), a)).toBeGreaterThanOrEqual(MIN_DISTANCE);
  });

  test("maps today's three close colours as the spec says and leaves the rest alone", () => {
    expect(markColour('#b45309')).toBe('#4d7c0f');
    expect(markColour('#BE123C')).toBe('#a21caf');
    expect(markColour('#9f1239')).toBe('#86198f');
    expect(markColour('#4f46e5')).toBe('#4f46e5');
    expect(markColour(undefined)).toBe('#475569');
  });
});

describe('shortcuts', () => {
  test('ids are unique and every group is listed', () => {
    expect(new Set(SHORTCUTS.map((s) => s.id)).size).toBe(SHORTCUTS.length);
    for (const s of SHORTCUTS) expect(SHORTCUT_GROUPS).toContain(s.group);
    expect(SHORTCUTS.find((s) => s.id === 'go.inbox')?.keys).toEqual([['G'], ['I']]);
  });

  test('the Present key shown on a board is the one the canvas binds', async () => {
    const { readFileSync } = await import('node:fs');
    const canvas = readFileSync(`${__dirname}/../public/canvas/app.js`, 'utf8');
    expect(canvas).toContain("{ cmd: 'present', key: 'p', mod: true, shift: true }");
    expect(SHORTCUTS.find((s) => s.id === 'board.present')?.keys).toEqual([['Mod', 'Shift', 'P']]);
  });

  test('keys read as a Mac shows them, and in words elsewhere', () => {
    expect(keyLabel('Mod', true)).toBe('⌘');
    expect(keyLabel('Mod', false)).toBe('Ctrl');
    expect(keyLabel('Enter', true)).toBe('↵');
    expect(keyLabel('K', false)).toBe('K');
  });
});

describe('QueryState', () => {
  const view = (data: string[] | undefined, status?: 'LoadingFirstPage' | 'Exhausted') =>
    h(QueryState<string[]>, {
      data,
      status,
      skeleton: h('i', { id: 'skeleton' }),
      empty: h('i', { id: 'empty' }),
      children: (d: string[]) => h('i', { id: 'rows' }, d.join(',')),
    });

  test('shows nothing for the first 150 ms, then the skeleton', () => {
    vi.useFakeTimers();
    render(view(undefined));
    expect(host.innerHTML).toBe('');
    act(() => vi.advanceTimersByTime(SKELETON_DELAY_MS - 1));
    expect(host.querySelector('#skeleton')).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(host.querySelector('#skeleton')).not.toBeNull();
  });

  test('never calls a loading first page empty', () => {
    vi.useFakeTimers();
    render(view([], 'LoadingFirstPage'));
    act(() => vi.advanceTimersByTime(SKELETON_DELAY_MS));
    expect(host.querySelector('#empty')).toBeNull();
    expect(host.querySelector('#skeleton')).not.toBeNull();
  });

  test('shows empty for a confirmed empty result and the rows otherwise', () => {
    render(view([], 'Exhausted'));
    expect(host.querySelector('#empty')).not.toBeNull();
    render(view(['a', 'b']));
    expect(host.querySelector('#rows')?.textContent).toBe('a,b');
  });
});

describe('List and ListRow', () => {
  test('a grid of rows with the waiting dot in the gutter and the selection on the row', () => {
    const picked = vi.fn();
    render(
      h(List, { 'aria-label': 'Issues', columns: ['56px'] }, [
        h(ListGroup, { key: 'g', label: 'Todo', count: 2 }),
        h(ListRow, { key: 'a', title: 'First', waiting: true, selected: true, onSelectedChange: picked, lead: [h('span', { key: 'k' }, 'LAU-1')] }),
        h(ListRow, { key: 'b', title: 'Second', href: '/w/1/issues/2', trailing: ['2h'] }),
      ]),
    );
    const grid = host.querySelector('[role=grid]')!;
    expect(grid.getAttribute('aria-label')).toBe('Issues');
    const rows = grid.querySelectorAll('[data-slot=list-row]');
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute('aria-selected')).toBe('true');
    expect(rows[0].querySelector('.bg-brand')).not.toBeNull();
    expect(rows[1].querySelector('.bg-brand')).toBeNull();
    expect(rows[1].querySelector('a')?.getAttribute('href')).toBe('/w/1/issues/2');
    // The title link is not nested inside another control.
    expect(rows[1].querySelector('button a, a button')).toBeNull();
  });

  test('tree mode uses tree roles with a level', () => {
    render(h(List, { 'aria-label': 'Folders', mode: 'tree' }, h(ListRow, { title: 'Docs', depth: 2, expanded: true })));
    const item = host.querySelector('[role=tree] [role=treeitem]')!;
    expect(item.getAttribute('aria-level')).toBe('3');
    expect(item.getAttribute('aria-expanded')).toBe('true');
  });
});

describe('Skeletons', () => {
  test('widths come from the row index, never at random', () => {
    expect([0, 1, 2, 3, 4].map(barWidth)).toEqual(['40%', '55%', '70%', '85%', '40%']);
    render(h(ListSkeleton, { rows: 3 }));
    expect(host.querySelectorAll('[data-slot=skeleton]').length).toBe(6);
    render(h(PageSkeleton, { kind: 'record' }));
    expect(host.querySelector('[data-kind=record]')).not.toBeNull();
  });
});

describe('Empty', () => {
  test('one line and at most one action, with the texture only on a full panel', () => {
    render(h(Empty, { line: 'No issues', action: { label: 'New issue', href: '/new' } }));
    expect(host.querySelector('p')?.textContent).toBe('No issues');
    expect(host.querySelectorAll('a, button')).toHaveLength(1);
    expect(host.querySelector('[data-texture-field]')).not.toBeNull();
    render(h(Empty, { line: 'None', texture: false }));
    expect(host.querySelector('[data-texture-field]')).toBeNull();
  });
});

describe('FilterChip', () => {
  test('shows two values then a count, and removes', () => {
    expect(chipValue(['Todo'])).toBe('Todo');
    expect(chipValue(['Todo', 'Done', 'Canceled', 'Backlog'])).toBe('Todo, Done +2');
    const remove = vi.fn();
    render(h(FilterChip, { field: 'Status', op: 'is any of', values: ['Todo'], onRemove: remove }));
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Remove Status filter"]')!.click());
    expect(remove).toHaveBeenCalledOnce();
  });
});

describe('SegmentedControl', () => {
  test('is a radiogroup whose arrows move the choice', () => {
    const change = vi.fn();
    const items = [
      { value: 'list', label: 'List' },
      { value: 'board', label: 'Board' },
    ];
    render(h(SegmentedControl<string>, { value: 'list', onValueChange: change, items, 'aria-label': 'View' }));
    const radios = host.querySelectorAll('[role=radiogroup] [role=radio]');
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
    act(() => radios[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
    expect(change).toHaveBeenCalledWith('board');
  });
});

describe('useLocality', () => {
  test('only the Local home in the desktop window is local', () => {
    expect(localityOf('local')).toBe('hosted');
    vi.stubGlobal('__KRNL_LOCAL__', { token: 't' });
    expect(localityOf('local')).toBe('local');
    expect(localityOf('vps-1')).toBe('hosted');
    expect(localityOf(undefined)).toBe('hosted');
  });
});

describe('texture setting', () => {
  test('defaults to Dither, keeps its key and marks <html>', () => {
    localStorage.removeItem(TEXTURE_KEY);
    expect(TEXTURE_KEY).toBe('atlas.texture');
    expect(readTexture()).toBe('dither');
    writeTexture('grain');
    expect(localStorage.getItem('atlas.texture')).toBe('grain');
    expect(document.documentElement.dataset.texture).toBe('grain');
    localStorage.setItem(TEXTURE_KEY, 'sparkles');
    expect(readTexture()).toBe('dither');
  });
});

describe('the rest of the gate list', () => {
  test('NotFound says which kind of missing', () => {
    expect(notFoundLine('route')).toBe('This page does not exist');
    expect(notFoundLine('record', 'issue')).toBe('This issue does not exist or was deleted');
  });

  test('the agent glyph is 14 px, never orange, and the field is out of reach', () => {
    render(h('div', null, h(AgentGlyph, { state: 'failed' }), h(TextureField, { surface: 'band' })));
    const svg = host.querySelector('svg')!;
    expect(svg.getAttribute('width')).toBe('14');
    expect(svg.getAttribute('class')).toContain('text-danger-fg');
    expect(svg.outerHTML).not.toMatch(/brand|primary-fill|orange/);
    const field = host.querySelector<HTMLElement>('[data-texture-field]')!;
    expect(field.getAttribute('aria-hidden')).toBe('true');
    expect(field.style.pointerEvents).toBe('none');
  });

  test('ContextMenu keeps its children until 2b gives it a menu', () => {
    const items = [{ id: 'a', label: 'Archive' }, { separator: true as const }];
    render(h(ContextMenu, { items }, h('span', { id: 'child' }, 'row')));
    expect(host.querySelector('#child')).not.toBeNull();
    expect(items.filter(isMenuItem)).toHaveLength(1);
  });
});

describe('hue-budget', () => {
  const image = (width: number, height: number, paint: (x: number, y: number) => [number, number, number]) => {
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const [r, g, b] = paint(x, y);
        data.set([r, g, b, 255], (y * width + x) * 4);
      }
    return { width, height, data };
  };

  test('counts orange and hue families, and leaves out what the boxes name', () => {
    // Grey ground, an orange square at the top left, a blue one at the bottom right, and one blue speck.
    const img = image(40, 40, (x, y) => (x < 10 && y < 10 ? [0xea, 0x47, 0x11] : x >= 30 && y >= 30 ? [0x1d, 0x4e, 0xd8] : x === 20 && y === 20 ? [0, 0, 255] : [20, 20, 19]));
    const all = analyse(img);
    expect(all.orange).toBe(100);
    expect(all.families).toHaveLength(2);
    const marked = analyse(img, { dpr: 1, exclude: [{ x: 0, y: 0, w: 10, h: 10 }] });
    expect(marked.orange).toBe(0);
    expect(marked.families).toHaveLength(1);
  });

  test('counts danger red as a hue family but never as orange, and brand orange beside it still as orange', () => {
    // The danger reds (--danger-fg, #c4302a light and #ec6a62 dark) sit 8 to 10 degrees from the brand's hue.
    for (const red of [[0xc4, 0x30, 0x2a], [0xec, 0x6a, 0x62]] as [number, number, number][]) {
      const img = image(40, 40, (x, y) => (x < 10 && y < 10 ? red : x >= 30 && y >= 30 ? [0xea, 0x47, 0x11] : [20, 20, 19]));
      const counted = analyse(img);
      expect(counted.orange).toBe(100);
      expect(counted.families.length).toBeGreaterThan(0);
    }
  });

  test('a box leaves out only what its entry says', () => {
    const orange = image(20, 20, (x, y) => (x < 10 && y < 10 ? [0xea, 0x47, 0x11] : [20, 20, 19]));
    const box = (out?: string[]) => ({ dpr: 1, exclude: [{ x: 0, y: 0, w: 10, h: 10, ...(out && { out }) }] });
    // A project mark or a status glyph is not a family, but orange in it still counts.
    expect(analyse(orange, box(['families']))).toEqual({ families: [], orange: 100 });
    expect(analyse(orange, box(['orange'])).orange).toBe(0);
    expect(analyse(orange, box(['orange'])).families).toHaveLength(1);
    expect(analyse(orange, box())).toEqual({ families: [], orange: 0 });
    // Where two boxes overlap, both leave out what they say, in either order.
    for (const exclude of [
      [{ x: 0, y: 0, w: 10, h: 10, out: ['families'] }, { x: 0, y: 0, w: 10, h: 10, out: ['orange'] }],
      [{ x: 0, y: 0, w: 10, h: 10, out: ['orange'] }, { x: 0, y: 0, w: 10, h: 10, out: ['families'] }],
    ])
      expect(analyse(orange, { dpr: 1, exclude })).toEqual({ families: [], orange: 0 });
    // At 2x a box in CSS px covers twice the pixels each way.
    const big = image(40, 40, (x, y) => (x < 20 && y < 20 ? [0xea, 0x47, 0x11] : [20, 20, 19]));
    expect(analyse(big, { dpr: 2, exclude: [{ x: 0, y: 0, w: 10, h: 10 }] })).toEqual({ families: [], orange: 0 });
  });

  test('the print is left out as faint amber only: a real colour drawn over it still counts', () => {
    // The dark print: --texture-ink-accent #ff7a2f at 0.22 over the chrome, an orange button over part of it.
    const print = [Math.round(0xff * 0.22 + 17 * 0.78), Math.round(0x7a * 0.22 + 17 * 0.78), Math.round(0x2f * 0.22 + 17 * 0.78)] as [number, number, number];
    const texture = { dpr: 1, exclude: [{ x: 0, y: 0, w: 40, h: 40, out: ['print'] }] };
    const bare = image(40, 40, () => print);
    expect(analyse(bare).families).toHaveLength(1);
    expect(analyse(bare, texture)).toEqual({ families: [], orange: 0 });
    const img = image(40, 40, (x, y) => (x >= 30 && y >= 30 ? [0xea, 0x47, 0x11] : y >= 30 ? [0x1d, 0x4e, 0xd8] : print));
    const left = analyse(img, texture);
    expect(left.orange).toBe(100);
    expect(left.families.map((f: { from: number }) => f.from).sort((a: number, b: number) => a - b)).toEqual([30, 240]);
  });

  test('reads the boxes as the page shows them: hidden elements give none, and a clipping ancestor cuts a box', () => {
    const rect = (x: number, y: number, w: number, h: number) => () => DOMRect.fromRect({ x, y, width: w, height: h });
    host.innerHTML = '<div id="scroller" style="overflow-x: auto; overflow-y: auto"><span data-slot="avatar" id="cut"></span></div><span data-slot="avatar" id="hidden" style="display: none"></span><i data-krnl-mark id="mark"></i>';
    host.querySelector<HTMLElement>('#scroller')!.getBoundingClientRect = rect(0, 100, 300, 200);
    host.querySelector<HTMLElement>('#cut')!.getBoundingClientRect = rect(10, 80, 24, 24);
    host.querySelector<HTMLElement>('#hidden')!.getBoundingClientRect = rect(10, 10, 24, 24);
    host.querySelector<HTMLElement>('#mark')!.getBoundingClientRect = rect(500, 500, 20, 20);
    const { exclude } = boxesIn(ALLOWED, document);
    // The avatar grows 3 px for its presence ring, then the scroller cuts what lies above its top.
    expect(exclude).toEqual([
      { kind: 'mark', x: 500, y: 500, w: 20, h: 20, out: ['families', 'orange'] },
      { kind: 'avatar', x: 7, y: 100, w: 30, h: 7, out: ['families'] },
    ]);
  });

  test('a chart leaves out only its own pixels: what sits over it still counts', () => {
    const rect = (x: number, y: number, w: number, h: number) => () => DOMRect.fromRect({ x, y, width: w, height: h });
    // The history map: a canvas that fills its page, its framed minimap, a see-through layer over all of it, a panel
    // on the right with an orange button, and a line of text further down the page.
    host.innerHTML =
      '<div id="page"><canvas data-chart id="map"></canvas><div id="frame" style="background-color: rgb(255, 255, 255)"><canvas data-chart id="mini"></canvas></div><div id="veil"><aside id="panel" style="background-color: rgb(255, 255, 255)"><button id="go" style="background-color: rgb(234, 71, 17)">Go</button></aside></div><p id="below">Further down</p></div>';
    host.querySelector<HTMLElement>('#page')!.getBoundingClientRect = rect(0, 0, 200, 100);
    host.querySelector<HTMLElement>('#map')!.getBoundingClientRect = rect(0, 0, 200, 100);
    host.querySelector<HTMLElement>('#frame')!.getBoundingClientRect = rect(10, 60, 40, 30);
    host.querySelector<HTMLElement>('#mini')!.getBoundingClientRect = rect(12, 62, 36, 26);
    host.querySelector<HTMLElement>('#veil')!.getBoundingClientRect = rect(0, 0, 200, 100);
    host.querySelector<HTMLElement>('#panel')!.getBoundingClientRect = rect(119.5, 0, 80.5, 100);
    host.querySelector<HTMLElement>('#go')!.getBoundingClientRect = rect(130, 10, 20, 20);
    host.querySelector<HTMLElement>('#below')!.getBoundingClientRect = rect(0, 300, 200, 20);
    const { exclude } = boxesIn(ALLOWED, document);
    // The layer draws nothing, so it cuts nothing. The panel does, and its edge is taken to the whole px outside it.
    // The minimap's frame cuts the map too. The minimap is a chart of its own: the map under it does not cut it.
    const out = ['families', 'orange'];
    expect(exclude).toEqual([
      { kind: 'chart', x: 0, y: 0, w: 119, h: 60, out },
      { kind: 'chart', x: 0, y: 90, w: 119, h: 10, out },
      { kind: 'chart', x: 0, y: 60, w: 10, h: 30, out },
      { kind: 'chart', x: 50, y: 60, w: 69, h: 30, out },
      { kind: 'chart', x: 12, y: 62, w: 36, h: 26, out },
    ]);
    const orange = [0xea, 0x47, 0x11] as [number, number, number];
    const within = (x: number, y: number, left: number) => x >= left && x < left + 20 && y >= 10 && y < 30;
    const img = image(200, 100, (x, y) => (within(x, y, 10) || within(x, y, 130) ? orange : [20, 20, 19]));
    // Orange on the map is the chart's own. The button's is not: it fails the budget as it would on any page.
    expect(analyse(img, { dpr: 1, exclude }).orange).toBe(400);
    expect(analyse(img, { dpr: 1, exclude }).families).toHaveLength(1);
    // With the map's whole box left out, as it once was, the button would have passed.
    expect(analyse(img, { dpr: 1, exclude: [{ x: 0, y: 0, w: 200, h: 100, out: ['families', 'orange'] }] })).toEqual({ families: [], orange: 0 });
    // A chart with a panel in the middle of it is left in pieces round the panel, none of them overlapping.
    host.querySelector('#frame')!.remove();
    host.querySelector<HTMLElement>('#panel')!.getBoundingClientRect = rect(50, 20, 100, 60);
    host.querySelector<HTMLElement>('#go')!.getBoundingClientRect = rect(60, 30, 20, 20);
    expect(boxesIn(ALLOWED, document).exclude.map(({ x, y, w, h }: { x: number; y: number; w: number; h: number }) => [x, y, w, h])).toEqual([
      [0, 0, 200, 20],
      [0, 80, 200, 20],
      [0, 20, 50, 60],
      [150, 20, 50, 60],
    ]);
  });

  // Each entry leaves a colour out of checklist 3 and 5, so each needs the spec section that allows it. A new one
  // is added here and in the script together, with its section.
  test('leaves out only what the spec allows, each with its section', () => {
    type Entry = { kind: string; selector: string; out: string[]; spec: string; why: string; grow?: number; own?: boolean };
    expect((ALLOWED as Entry[]).map((a) => [a.kind, a.selector, a.out.join(' ')])).toEqual([
      ['mark', '[data-krnl-mark]', 'families orange'],
      ['avatar', '[data-slot="avatar"]', 'families'],
      ['project', '[data-slot="project-mark"]', 'families'],
      ['status', '[data-slot="status-glyph"], [data-slot="priority-glyph"]', 'families'],
      ['waiting', '[data-slot="waiting-dot"], [data-slot="sidebar-menu-badge"][data-waiting]', 'families orange'],
      ['texture', '.texture-field:is([data-texture-field="band"], [data-texture-field="empty"], [data-texture-field="foot"])', 'print'],
      ['chart', '[data-chart]', 'families orange'],
      ['provider', '[data-provider-mark]', 'families orange'],
      ['landing', '.landing', 'families orange'],
    ]);
    for (const a of ALLOWED as Entry[]) {
      expect(a.spec).toMatch(/^(\d\.\d+|\d)\b/);
      expect(a.why.length).toBeGreaterThan(20);
    }
    // Only avatars reach past their box: the presence ring, 2.5 px out (spec 2.5).
    expect((ALLOWED as Entry[]).filter((a) => a.grow).map((a) => [a.kind, a.grow])).toEqual([['avatar', 3]]);
    // A chart can fill a page, so it is held to its own pixels: what is drawn over it counts.
    expect((ALLOWED as Entry[]).filter((a) => a.own).map((a) => a.kind)).toEqual(['chart']);
  });

  // Checklist 3 and 5 (spec 9) as a command anyone can run on a folder of screenshots (U74).
  test('is an npm script that fails on what it is meant to', () => {
    const scripts = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8')).scripts;
    expect(scripts['hue-budget']).toBe('node scripts/hue-budget.mjs --check');
    const family = (from: number) => ({ from, to: from + 30, pixels: 100 });
    const three = [family(0), family(60), family(210)];
    expect(overBudget({ file: 'issues-dark-1440.png', families: three, orange: 0 })).toEqual([]);
    expect(overBudget({ file: 'issues-dark-1440.png', families: [...three, family(120)], orange: 0 })).toEqual([
      '4 hue families, more than 3',
    ]);
    expect(overBudget({ file: 'issues-dark-1440.png', families: three, orange: 12 })).toEqual(['12 orange px with nothing waiting']);
    // A screen seeded with something waiting may show orange: the Inbox count and the waiting dot.
    expect(overBudget({ file: 'inbox-dark-1440.png', families: three, orange: 12 }, { waiting: ['inbox'] })).toEqual([]);
  });

  test('reads a folder as the pictures in it', () => {
    const fs = { isDir: (p: string) => p === 'shots', list: () => ['b.png', 'a.png', 'a.png.boxes.json', 'log.txt'] };
    expect(pictures(['shots', 'one.png'], fs)).toEqual(['shots/a.png', 'shots/b.png', 'one.png']);
  });

  test('exits 1 on a folder over the budget, 0 when its orange waits on you, and 2 on no pictures', () => {
    const { PNG } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
    const dir = mkdtempSync(join(tmpdir(), 'hue-budget-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const write = (name: string, paint: (x: number, y: number) => [number, number, number]) => {
        const png = new PNG({ width: 20, height: 20 });
        const img = image(20, 20, paint);
        png.data = Buffer.from(img.data);
        writeFileSync(join(dir, name), PNG.sync.write(png));
      };
      write('issues-light-1440.png', () => [20, 20, 19]);
      expect(hueBudget(['--check', dir])).toBe(0);
      write('inbox-light-1440.png', (x, y) => (x < 10 && y < 10 ? [0xea, 0x47, 0x11] : [20, 20, 19]));
      expect(hueBudget(['--check', dir])).toBe(1);
      expect(hueBudget([dir])).toBe(0);
      expect(hueBudget(['--check', '--waiting', 'inbox', dir])).toBe(0);
      expect(hueBudget(['--check', '--waiting', 'hue-budget', dir])).toBe(1);
      expect(hueBudget(['--check'])).toBe(2);
      expect(hueBudget(['--check', join(dir, 'missing')])).toBe(2);
    } finally {
      log.mockRestore();
      error.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('issue board card (spec 7, Project issues list and board)', () => {
  test('the key lines up with the title: the closed select slot takes back the gap of the row it sits in', () => {
    // It sat 6 px right of the title on a computer: the slot was 0 wide but the row's gap still came after it.
    const source = readFileSync(join(__dirname, '../src/issues/IssuesPage.tsx'), 'utf8');
    const card = source.slice(source.indexOf('function BoardCard('));
    const row = card.match(/<div className="([^"]*)">\s*\{canEdit && \(/)![1].split(' ');
    const slot = card.match(/<span className="([^"]*)">\s*<SelectCheck/)![1].split(' ');
    expect(row).toContain('gap-2');
    expect(slot).toContain('w-0');
    expect(slot).toContain('-mr-2');
    // Open, it holds the 16 px box and the 8 px the margin took back.
    expect(slot.filter((c) => /(^|:)w-\d+$/.test(c) && !c.endsWith('w-0'))).toEqual([
      'group-hover/card:w-6',
      'group-focus-within/card:w-6',
      '[&:has([data-checked])]:w-6',
      '[[data-selecting]_&]:w-6',
    ]);
  });
});
