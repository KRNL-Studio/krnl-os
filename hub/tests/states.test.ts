// @vitest-environment happy-dom
// Wave 2c: Skeleton, QueryState and Empty (docs/design/kernel-ui-spec.md 3.13 and 3.14).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { isEmptyResult, QueryState, SKELETON_DELAY_MS, useSkeletonDelay, whenAll } from '../src/shell/QueryState';
import { Empty } from '../src/components/ui/empty';
import { List, ListRow, type ListDensity, type ListLayout } from '../src/components/ui/list-row';
import { barWidth, ListSkeleton, PageSkeleton, Skeleton } from '../src/components/ui/skeleton';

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

const render = (node: ReactNode) => act(() => root.render(h(MemoryRouter, null, node)));

describe('QueryState', () => {
  const view = (data: string[] | null | undefined, status?: 'LoadingFirstPage' | 'LoadingMore' | 'Exhausted') =>
    h(QueryState<string[] | null>, {
      data,
      status,
      skeleton: h('i', { id: 'skeleton' }),
      empty: h('i', { id: 'empty' }),
      children: (d: string[]) => h('i', { id: 'rows' }, d.join(',')),
    });

  test('a missing record is empty, so a record page passes NotFound as empty', () => {
    render(view(null));
    expect(host.querySelector('#empty')).not.toBeNull();
    expect(host.querySelector('#rows')).toBeNull();
  });

  test('loading more keeps the rows on screen', () => {
    render(view(['a'], 'LoadingMore'));
    expect(host.querySelector('#rows')?.textContent).toBe('a');
  });

  test('a refetch to new arguments waits 150 ms again before the skeleton', () => {
    vi.useFakeTimers();
    render(view(['a']));
    render(view(undefined));
    expect(host.innerHTML).toBe('');
    act(() => vi.advanceTimersByTime(SKELETON_DELAY_MS - 1));
    expect(host.querySelector('#skeleton')).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(host.querySelector('#skeleton')).not.toBeNull();
    render(view(['b']));
    render(view(undefined));
    // The delay starts over: a skeleton from the last load does not flash on the next one.
    expect(host.querySelector('#skeleton')).toBeNull();
  });

  test('a custom empty test, and the default one', () => {
    render(
      h(QueryState<{ items: number[] }>, {
        data: { items: [] },
        isEmpty: (d: { items: number[] }) => d.items.length === 0,
        skeleton: null,
        empty: h('i', { id: 'empty' }),
        children: () => h('i', { id: 'rows' }),
      }),
    );
    expect(host.querySelector('#empty')).not.toBeNull();
    expect([null, [], [1], {}, 0, ''].map(isEmptyResult)).toEqual([true, true, false, false, false, false]);
  });

  test('whenAll waits for every query', () => {
    expect(whenAll(1, undefined)).toBeUndefined();
    expect(whenAll(undefined, [])).toBeUndefined();
    expect(whenAll(1, [], null)).toEqual([1, [], null]);
  });

  test('useSkeletonDelay is false for 150 ms, then true until the load ends', () => {
    vi.useFakeTimers();
    let late = false;
    const Probe = ({ loading }: { loading: boolean }) => {
      late = useSkeletonDelay(loading);
      return null;
    };
    render(h(Probe, { loading: true }));
    expect(late).toBe(false);
    act(() => vi.advanceTimersByTime(SKELETON_DELAY_MS));
    expect(late).toBe(true);
    render(h(Probe, { loading: false }));
    expect(late).toBe(false);
  });
});

describe('Skeleton', () => {
  test('a bar on the muted fill with the small radius and the pulse', () => {
    render(h(Skeleton, { className: 'h-2.5' }));
    const bar = host.querySelector('[data-slot=skeleton]')!;
    expect(bar.className).toContain('bg-muted');
    expect(bar.className).toContain('rounded-xs');
    expect(bar.className).toContain('skeleton');
  });

  test('the pulse is 1 to 0.5 over --dur-pulse and stops for reduced motion', () => {
    const css = readFileSync(join(__dirname, '../src/components/ui/states.css'), 'utf8');
    expect(css).toMatch(/50%\s*\{\s*opacity:\s*0\.5;/);
    expect(css).toMatch(/animation: skeleton-pulse var\(--dur-pulse\) ease-in-out infinite/);
    expect(css).toMatch(/prefers-reduced-motion: reduce\)\s*\{\s*\.skeleton\s*\{\s*animation: none/);
  });
});

describe('ListSkeleton', () => {
  /** The classes that set a row's height and side padding. */
  const geometry = (el: Element) => [...el.classList].filter((c) => /^(h-|min-h-|pl-|pr-)/.test(c)).sort();

  test.each([
    ['compact', 'column'],
    ['default', 'column'],
    ['two-line', 'column'],
    ['default', 'full'],
    ['default', 'flush'],
    ['default', 'connected'],
    ['two-line', 'connected'],
  ] as [ListDensity, ListLayout][])('a %s row in a %s list has the real row geometry', (density, layout) => {
    render(h(List, { 'aria-label': 'Rows', density, layout }, h(ListRow, { title: 'Real' })));
    const list = host.querySelector('[data-slot=list]')!;
    const row = host.querySelector('[data-slot=list-row]')!;
    const realRow = geometry(row);
    const bleed = list.classList.contains('-mx-3');
    render(h(ListSkeleton, { density, layout, rows: 1 }));
    expect(geometry(host.querySelector('[data-slot=skeleton-row]')!)).toEqual(realRow);
    expect(host.querySelector('[data-slot=list-skeleton]')!.classList.contains('-mx-3')).toBe(bleed);
  });

  test('cells follow the column widths: a glyph, an avatar, a text bar', () => {
    render(h(ListSkeleton, { rows: 1, columns: ['16px', '24px', '56px'], trailingColumns: ['20px', '64px'] }));
    const cells = host.querySelectorAll<HTMLElement>('[data-slot=skeleton-cell]');
    expect([...cells].map((c) => c.style.width)).toEqual(['16px', '24px', '56px', '20px', '64px']);
    expect(cells[0].firstElementChild!.className).toContain('size-(--work-status)');
    expect(cells[1].firstElementChild!.className).toContain('rounded-full');
    expect(cells[2].firstElementChild!.className).toContain('h-2.25');
    expect(cells[3].className).toContain('justify-end');
  });

  test('with `menu`, a row keeps the "⋯" slot last, as wide as the real one, so the trailing cells do not move', () => {
    const menu = [{ id: 'open', label: 'Open', onSelect: () => {} }];
    render(h(List, { 'aria-label': 'Rows' }, h(ListRow, { title: 'Real', trailing: ['1m'], menu })));
    const real = host.querySelector('[data-slot=row-menu]')!;
    const realClasses = [...real.classList].filter((c) => /^-?m[rl]-/.test(c));
    render(h(ListSkeleton, { rows: 1, trailingColumns: ['64px'], menu: true }));
    const slot = host.querySelector('[data-slot=skeleton-row] > div')!.lastElementChild!;
    expect(slot.getAttribute('data-slot')).toBe('skeleton-menu');
    // The real slot holds a 24 px icon-xs button (w-6) and pulls in by the same margin.
    expect(slot.className).toContain('w-6');
    expect([...slot.classList].filter((c) => /^-?m[rl]-/.test(c))).toEqual(realClasses);
    render(h(ListSkeleton, { rows: 1, trailingColumns: ['64px'] }));
    expect(host.querySelector('[data-slot=skeleton-menu]')).toBeNull();
    // The phone rule gives it the real "⋯"'s 44 px.
    const css = readFileSync(join(__dirname, '../src/mobile.css'), 'utf8');
    expect(css).toContain("[data-slot='skeleton-menu'] { width: 44px; margin-right: 0; }");
  });

  test('two-line rows draw a second, shorter bar and lead with an avatar', () => {
    render(h(ListSkeleton, { density: 'two-line', rows: 1 }));
    const row = host.querySelector('[data-slot=skeleton-row]')!;
    expect(row.className).toContain('min-h-(--ui-detail)');
    expect(row.querySelectorAll('.h-2\\.5, .h-2\\.25')).toHaveLength(2);
    expect(row.querySelector('[data-slot=skeleton-cell] .rounded-full')).not.toBeNull();
  });

  test('widths come from the row index, so two renders are the same', () => {
    render(h(ListSkeleton, { rows: 6, columns: ['56px'] }));
    const first = host.innerHTML;
    render(h(ListSkeleton, { rows: 6, columns: ['56px'] }));
    expect(host.innerHTML).toBe(first);
    const bars = [...host.querySelectorAll<HTMLElement>('.max-w-120 [data-slot=skeleton]')].map((b) => b.style.width);
    expect(bars).toEqual([0, 1, 2, 3, 4, 5].map(barWidth));
  });

  test('screen readers hear one status, not the bars, and nobody reads "Loading…"', () => {
    render(h(ListSkeleton, { rows: 3, group: true }));
    const status = host.querySelector('[role=status]')!;
    expect(status.querySelector('.sr-only')?.textContent).toBe('Loading the list');
    expect(host.querySelectorAll('[data-slot=skeleton-row][aria-hidden]')).toHaveLength(3);
    expect(host.querySelector('[data-slot=skeleton-group]')).not.toBeNull();
    expect(host.textContent).not.toMatch(/…|\.\.\./);
  });
});

describe('PageSkeleton', () => {
  test.each(['list', 'record', 'doc', 'settings'] as const)('%s draws a body in its final layout', (kind) => {
    render(h(PageSkeleton, { kind }));
    const body = host.querySelector(`[data-slot=page-skeleton][data-kind=${kind}]`)!;
    expect(body).not.toBeNull();
    expect(body.querySelectorAll('[data-slot=skeleton]').length).toBeGreaterThan(4);
    expect(host.querySelector('[role=status]')).not.toBeNull();
    expect(host.textContent).not.toMatch(/Loading…|Loading\.\.\./);
  });

  test('a list page uses the list width, a full page runs rows edge to edge', () => {
    render(h(PageSkeleton, { kind: 'list' }));
    expect(host.querySelector('[data-kind=list]')!.className).toContain('max-w-240');
    expect(host.querySelector('[data-slot=list-skeleton]')!.getAttribute('data-layout')).toBe('column');
    render(h(PageSkeleton, { kind: 'list', width: 'full', density: 'compact' }));
    const list = host.querySelector('[data-slot=list-skeleton]')!;
    expect(list.getAttribute('data-layout')).toBe('full');
    expect(list.getAttribute('data-density')).toBe('compact');
  });

  test('a record has the properties column with its hairline; settings its padded rows', () => {
    render(h(PageSkeleton, { kind: 'record' }));
    expect(host.querySelector('.w-70.border-l')).not.toBeNull();
    expect(host.querySelectorAll('.w-70 .h-8')).toHaveLength(6);
    render(h(PageSkeleton, { kind: 'settings' }));
    expect(host.querySelectorAll('.rounded-lg.border [class~="min-h-(--space-row)"][class~="py-(--space-inset)"]')).toHaveLength(4);
  });
});

describe('Empty', () => {
  const empty = () => host.querySelector<HTMLElement>('.empty')!;

  test('says what is not here, what to do about it, and does it', () => {
    const onClick = vi.fn();
    render(h(Empty, { line: 'No issues', hint: 'Press C to add one', action: { label: 'New issue', onClick } }));
    expect(empty().querySelector('p')!.textContent).toBe('No issues');
    expect(empty().querySelector('small')!.textContent).toBe('Press C to add one');
    const buttons = host.querySelectorAll('button');
    expect(buttons).toHaveLength(1);
    act(() => buttons[0].click());
    expect(onClick).toHaveBeenCalledOnce();
  });

  test('a way on that is a place is a link', () => {
    render(h(Empty, { line: 'Claude asked you', action: { label: 'Answer', href: '/w/1/inbox', variant: 'attention' } }));
    const link = host.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('/w/1/inbox');
    expect(link.getAttribute('data-variant') ?? link.className).toMatch(/attention|primary-fill/);
  });

  test('the print is for a page with a next step: not a section, a hint beside a list, or something that broke', () => {
    const action = { label: 'New issue', onClick: () => {} };
    const print = () => empty().querySelector('.empty-print');
    render(h(Empty, { line: 'No issues', action }));
    expect(print()?.getAttribute('aria-hidden')).toBe('true');
    render(h(Empty, { line: 'No issues', action, texture: false }));
    expect(print()).toBeNull();
    render(h(Empty, { line: 'Choose a page' }));
    expect(print()).toBeNull();
    render(h(Empty, { line: 'This page did not load', action, alert: true }));
    expect(print()).toBeNull();
  });

  test('something that broke is read out at once, and nothing else is', () => {
    render(h(Empty, { line: 'This page did not load', alert: true }));
    expect([empty().getAttribute('role'), empty().dataset.slot]).toEqual(['alert', 'error-panel']);
    render(h(Empty, { line: 'No issues' }));
    expect([empty().getAttribute('role'), empty().dataset.slot]).toEqual([null, 'empty']);
  });
});
