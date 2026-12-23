// @vitest-environment happy-dom
// The 2e controls (docs/design/kernel-ui-spec.md 3.5 to 3.7): the filter model, the Toolbar's four-control rule, the
// Filter popover's pages and keys, the chips row, FilterChip's segments and the SegmentedControl's keys.
import { act, createElement as h, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CircleDot, List as ListIcon, Columns3, Plus, User } from 'lucide-react';
import { TooltipProvider } from '../src/components/ui/tooltip';
import { SegmentedControl } from '../src/components/ui/segmented';
import { chipValue, FilterChip } from '../src/components/ui/filter-chip';
import { FilterButton, FilterChips, Toolbar, type ActiveFilter, type FilterField } from '../src/components/ui/toolbar';
import {
  isNegated,
  matchingFields,
  opFor,
  setNegated,
  setText,
  setValues,
  toggleValue,
  toolbarSlots,
} from '../src/lib/filters';

let root: Root;
let host: HTMLDivElement;
let phone = false;
let arrive = () => {};

beforeEach(() => {
  phone = false;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width') ? phone : query.includes('hover'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  }));
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const render = (el: React.ReactElement) =>
  act(async () => root.render(h(MemoryRouter, null, h(TooltipProvider, null, el))));
const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 0)));

async function press(key: string, target: EventTarget = document.body) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

const input = () => document.querySelector<HTMLInputElement>('[cmdk-input]');
async function type(q: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    set.call(input(), q);
    input()!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const items = () => [...document.querySelectorAll('[cmdk-item]')].map((i) => i.textContent?.trim());
const item = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('[cmdk-item]')].find((i) => i.textContent?.trim() === text)!;

const FIELDS: FilterField[] = [
  {
    id: 'status',
    label: 'Status',
    icon: CircleDot,
    values: () => [
      { id: 'todo', label: 'Todo' },
      { id: 'in_progress', label: 'In progress' },
      { id: 'done', label: 'Done' },
    ],
  },
  // Values that come later, as from a query: the test lets them through.
  {
    id: 'assignee',
    label: 'Assignee',
    icon: User,
    values: () => new Promise((done) => (arrive = () => done([{ id: 'u1', label: 'Maya Chen' }]))),
  },
  {
    id: 'pinned',
    label: 'Pinned',
    icon: User,
    single: true,
    values: () => [
      { id: 'yes', label: 'Pinned' },
      { id: 'no', label: 'Not pinned' },
    ],
  },
];

describe('the filter model', () => {
  test('the operator follows the number of values and keeps a negation', () => {
    expect(opFor(1)).toBe('is');
    expect(opFor(2)).toBe('is any of');
    expect(opFor(1, true)).toBe('is not');
    expect(opFor(3, true)).toBe('is none of');
    expect(isNegated('is none of')).toBe(true);
    expect(isNegated('contains')).toBe(false);
  });

  test('toggling values adds a filter, widens it, keeps "is not", and removes it when empty', () => {
    let f: ActiveFilter[] = [];
    f = toggleValue(f, { id: 'status' }, 'todo');
    expect(f).toEqual([{ field: 'status', op: 'is', values: ['todo'] }]);
    f = toggleValue(f, { id: 'status' }, 'done');
    expect(f).toEqual([{ field: 'status', op: 'is any of', values: ['todo', 'done'] }]);
    f = setNegated(f, 'status', true);
    expect(f[0].op).toBe('is none of');
    f = toggleValue(f, { id: 'status' }, 'done');
    expect(f[0]).toEqual({ field: 'status', op: 'is not', values: ['todo'] });
    expect(toggleValue(f, { id: 'status' }, 'todo')).toEqual([]);
  });

  test('a single-value field swaps its value, and a second pick of the same clears it', () => {
    let f = toggleValue([], { id: 'pinned', single: true }, 'yes');
    f = toggleValue(f, { id: 'pinned', single: true }, 'no');
    expect(f).toEqual([{ field: 'pinned', op: 'is', values: ['no'] }]);
    expect(toggleValue(f, { id: 'pinned', single: true }, 'no')).toEqual([]);
  });

  test('filters keep their order when one changes', () => {
    const f = setValues(setValues([], 'a', ['1']), 'b', ['2']);
    expect(setValues(f, 'a', ['1', '3']).map((x) => x.field)).toEqual(['a', 'b']);
  });

  test('a text filter is trimmed, replaced in place, and removed when blank', () => {
    let f = setText([], 'title', '  checkout ');
    expect(f).toEqual([{ field: 'title', op: 'contains', values: ['checkout'] }]);
    f = setText(f, 'title', 'cart');
    expect(f).toHaveLength(1);
    expect(setText(f, 'title', '  ')).toEqual([]);
    // A text filter has no "is not".
    expect(setNegated(f, 'title', true)[0].op).toBe('contains');
  });

  test('fields match by label, ignoring case', () => {
    expect(matchingFields(FIELDS, 'ASS').map((f) => f.id)).toEqual(['assignee']);
    expect(matchingFields(FIELDS, 'checkout')).toEqual([]);
  });

  test('a chip shows two values, then "+n"', () => {
    expect(chipValue(['A'])).toBe('A');
    expect(chipValue(['A', 'B'])).toBe('A, B');
    expect(chipValue(['A', 'B', 'C', 'D'])).toBe('A, B +2');
  });
});

describe('the four-control rule', () => {
  const all = { filter: {}, display: null, view: {}, action: {}, more: [{}] };
  test('the header shows Filter, Display, the view switch and one action, in that order, plus "⋯"', () => {
    expect(toolbarSlots(all, false)).toEqual(['filter', 'display', 'view', 'action', 'more']);
    expect(toolbarSlots(all, false).filter((s) => s !== 'more').length).toBeLessThanOrEqual(4);
  });
  test('on a phone the view switch moves into Display, which shows even with nothing else in it', () => {
    expect(toolbarSlots(all, true)).toEqual(['filter', 'display', 'action', 'more']);
    expect(toolbarSlots({ view: {} }, true)).toEqual(['display']);
  });
  test('a database has a search icon in place of the view switch', () => {
    expect(toolbarSlots({ filter: {}, display: null, search: {}, action: {} }, false)).toEqual([
      'filter',
      'display',
      'search',
      'action',
    ]);
  });
});

function Page() {
  const [filters, setFilters] = useState<ActiveFilter[]>([]);
  const [view, setView] = useState('list');
  return h(
    'div',
    null,
    h(Toolbar, {
      filter: { fields: FIELDS, value: filters, onChange: setFilters },
      display: h('p', { id: 'display-body' }, 'Group by'),
      view: {
        'aria-label': 'View',
        'iconOnly': true,
        'value': view,
        'onValueChange': setView,
        'items': [
          { value: 'list', label: 'List', icon: ListIcon },
          { value: 'board', label: 'Board', icon: Columns3 },
        ],
      },
      action: { label: 'New issue', icon: Plus, shortcut: 'issue.new', onClick: () => {} },
    }),
    filters.length > 0 &&
      h('div', { id: 'chips' }, h(FilterChips, { fields: FIELDS, value: filters, onChange: setFilters })),
    h('output', { id: 'state' }, JSON.stringify(filters)),
  );
}
const state = () => JSON.parse(document.querySelector('#state')!.textContent!) as ActiveFilter[];

describe('Toolbar', () => {
  test('lays out Filter, Display, the view switch and the action, each named', async () => {
    await render(h(Page));
    const bar = document.querySelector('[data-slot=toolbar]')!;
    const names = [...bar.querySelectorAll('button, [role=radiogroup]')]
      .filter((b) => !b.closest('[role=radiogroup]') || b.getAttribute('role') === 'radiogroup')
      .map((b) => b.getAttribute('aria-label'));
    expect(names).toEqual(['Filter', 'Display', 'View', 'New issue']);
    expect(bar.getAttribute('data-count')).toBe('4');
  });

  test('on a phone the view switch leaves the header and opens inside Display, in words', async () => {
    phone = true;
    await render(h(Page));
    const bar = document.querySelector('[data-slot=toolbar]')!;
    expect(bar.querySelector('[role=radiogroup]')).toBeNull();
    await act(async () => bar.querySelector<HTMLElement>('[data-slot=display-button]')!.click());
    await settle();
    const group = document.querySelector('[data-slot=popover-content] [role=radiogroup]')!;
    expect([...group.querySelectorAll('[role=radio]')].map((r) => r.textContent)).toEqual(['List', 'Board']);
    expect(document.querySelector('#display-body')).not.toBeNull();
  });
});

describe('Filter', () => {
  test('`/` opens it; a field opens its values; a value adds a chip; Backspace goes back', async () => {
    await render(h(Page));
    await press('/');
    await settle();
    expect(input()).not.toBeNull();
    expect(items()).toEqual(['Status', 'Assignee', 'Pinned']);
    await act(async () => item('Status').click());
    await settle();
    expect(items()).toEqual(['Todo', 'In progress', 'Done']);
    await act(async () => item('Todo').click());
    await act(async () => item('Done').click());
    expect(state()).toEqual([{ field: 'status', op: 'is any of', values: ['todo', 'done'] }]);
    // The values page stays open for more, and shows what is chosen.
    expect(item('Todo').getAttribute('data-checked')).toBe('true');
    await press('Backspace', input()!);
    expect(items()).toEqual(['Status2', 'Assignee', 'Pinned']);
    // The chips row reads the labels, not the ids.
    expect(document.querySelector('#chips [data-slot=filter-chip]')?.getAttribute('aria-label')).toBe(
      'Status is any of Todo, Done',
    );
  });

  test('`/` does nothing while typing in a field', async () => {
    await render(h('div', null, h('input', { id: 'other' }), h(Page)));
    const other = document.querySelector<HTMLInputElement>('#other')!;
    other.focus();
    await press('/', other);
    await settle();
    expect(input()).toBeNull();
  });

  test('typing what no field matches offers a title filter', async () => {
    await render(h(Page));
    await press('/');
    await settle();
    await type('stat');
    expect(items()).toEqual(['Status']);
    await type('checkout');
    expect(items()).toEqual(['Title contains ‘checkout’']);
    await act(async () => item('Title contains ‘checkout’').click());
    expect(state()).toEqual([{ field: 'title', op: 'contains', values: ['checkout'] }]);
  });

  test('values that come later show skeleton rows first', async () => {
    await render(h(Page));
    await press('/');
    await settle();
    await act(async () => item('Assignee').click());
    expect(document.querySelector('[data-slot=command-loading]')).not.toBeNull();
    await act(async () => arrive());
    await settle();
    expect(items()).toEqual(['Maya Chen']);
  });

  test('a single-value field closes the popover once chosen', async () => {
    await render(h(Page));
    await press('/');
    await settle();
    await act(async () => item('Pinned').click());
    await settle();
    await act(async () => item('Not pinned').click());
    await settle();
    expect(state()).toEqual([{ field: 'pinned', op: 'is', values: ['no'] }]);
    expect(document.querySelector('[data-slot=popover-content][data-open]')).toBeNull();
  });

  test('shows how many filters are set in its name', async () => {
    await render(
      h(FilterButton, { fields: FIELDS, value: [{ field: 'status', op: 'is', values: ['todo'] }], onChange: () => {} }),
    );
    expect(document.querySelector('[data-slot=filter-button]')?.getAttribute('aria-label')).toBe('Filter, 1 set');
  });
});

describe('FilterChips', () => {
  // The chips loaded a field's labels once. The filter menu loads its values afresh, so it can pick a folder made
  // since, whose chip then showed its bare id for as long as the page stayed open.
  test('a value picked after the labels loaded shows its label, not its id', async () => {
    let folders = [{ id: 'f1', label: 'Clients' }];
    const fields: FilterField[] = [{ id: 'folder', label: 'Folder', icon: ListIcon, values: () => folders }];
    await render(h(FilterChips, { fields, value: [{ field: 'folder', op: 'is', values: ['f1'] }], onChange: vi.fn() }));
    await settle();
    expect(host.querySelector('[data-slot=filter-chips]')?.textContent).toContain('Clients');
    folders = [...folders, { id: 'f2', label: 'Invoices' }];
    await render(h(FilterChips, { fields, value: [{ field: 'folder', op: 'is', values: ['f2'] }], onChange: vi.fn() }));
    await settle();
    expect(host.querySelector('[data-slot=filter-chips]')?.textContent).toContain('Invoices');
    expect(host.querySelector('[data-slot=filter-chips]')?.textContent).not.toContain('f2');
  });

  test('renders nothing with no filter, and Clear empties the filters', async () => {
    const change = vi.fn();
    await render(h(FilterChips, { fields: FIELDS, value: [], onChange: change }));
    expect(host.querySelector('[data-slot=filter-chips]')).toBeNull();
    await render(
      h(FilterChips, { fields: FIELDS, value: [{ field: 'status', op: 'is', values: ['todo'] }], onChange: change }),
    );
    const clear = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Clear')!;
    await act(async () => clear.click());
    expect(change).toHaveBeenCalledWith([]);
  });

  test('the operator segment switches "is" to "is not"', async () => {
    const change = vi.fn();
    await render(
      h(FilterChips, { fields: FIELDS, value: [{ field: 'status', op: 'is', values: ['todo'] }], onChange: change }),
    );
    await act(async () => host.querySelector<HTMLElement>('[data-segment=op]')!.click());
    await settle();
    await act(async () => item('is not').click());
    expect(change).toHaveBeenCalledWith([{ field: 'status', op: 'is not', values: ['todo'] }]);
  });

  test('removing a chip drops only its filter', async () => {
    const change = vi.fn();
    const value: ActiveFilter[] = [
      { field: 'status', op: 'is', values: ['todo'] },
      { field: 'title', op: 'contains', values: ['cart'] },
    ];
    await render(h(FilterChips, { fields: FIELDS, value, onChange: change }));
    await act(async () => host.querySelector<HTMLElement>('[aria-label="Remove Status filter"]')!.click());
    expect(change).toHaveBeenCalledWith([value[1]]);
    // A text filter reads in quotes, under the text field's name.
    expect(host.querySelectorAll('[data-slot=filter-chip]')[1].getAttribute('aria-label')).toBe(
      'Title contains ‘cart’',
    );
  });
});

describe('FilterChip', () => {
  test('each segment reports itself when it has no picker', async () => {
    const edit = vi.fn();
    await render(
      h(FilterChip, {
        field: 'Label',
        op: 'is any of',
        values: ['Bug', 'Phone', 'Design'],
        onEdit: edit,
        onRemove: () => {},
      }),
    );
    for (const seg of ['field', 'op', 'value'])
      act(() => host.querySelector<HTMLElement>(`[data-segment=${seg}]`)!.click());
    expect(edit.mock.calls.map((c) => c[0])).toEqual(['field', 'op', 'value']);
    expect(host.querySelector('[data-segment=value]')?.textContent).toBe('Bug, Phone +1');
  });

  test('every segment keeps the one focus ring, drawn inside the chip', async () => {
    await render(h(FilterChip, { field: 'Status', op: 'is', values: ['Todo'], onEdit: () => {}, onRemove: () => {} }));
    const buttons = [...host.querySelectorAll<HTMLElement>('[data-slot=filter-chip] > button')];
    expect(buttons).toHaveLength(4);
    for (const b of buttons) {
      expect(b.className).not.toMatch(/(^|\s)outline-(none|hidden)(\s|$)/);
      expect(b.className).toContain('focus-visible:-outline-offset-2');
    }
  });
});

describe('SegmentedControl', () => {
  test('Home and End jump, the arrows wrap, and the chosen segment is the one tab stop', async () => {
    const change = vi.fn();
    const items = ['a', 'b', 'c'].map((v) => ({ value: v, label: v.toUpperCase() }));
    await render(h(SegmentedControl<string>, { 'value': 'b', 'onValueChange': change, items, 'aria-label': 'Pick' }));
    const radios = [...host.querySelectorAll<HTMLElement>('[role=radio]')];
    expect(radios.map((r) => r.tabIndex)).toEqual([-1, 0, -1]);
    await press('End', radios[1]);
    await press('Home', radios[1]);
    await press('ArrowLeft', radios[0]);
    expect(change.mock.calls.map((c) => c[0])).toEqual(['c', 'a', 'c']);
  });

  test('clicking the chosen segment changes nothing; icon-only segments are named by their label', async () => {
    const change = vi.fn();
    await render(
      h(SegmentedControl<string>, {
        'value': 'list',
        'onValueChange': change,
        'iconOnly': true,
        'aria-label': 'View',
        'items': [
          { value: 'list', label: 'List', icon: ListIcon },
          { value: 'board', label: 'Board', icon: Columns3 },
        ],
      }),
    );
    const radios = [...host.querySelectorAll<HTMLElement>('[role=radio]')];
    expect(radios.map((r) => r.getAttribute('aria-label'))).toEqual(['List', 'Board']);
    await act(async () => radios[0].click());
    expect(change).not.toHaveBeenCalled();
    await act(async () => radios[1].click());
    expect(change).toHaveBeenCalledWith('board');
  });

  test('the chosen ground is one indicator, placed under the chosen segment', async () => {
    await render(
      h(SegmentedControl<string>, {
        'value': 'b',
        'onValueChange': () => {},
        'aria-label': 'Pick',
        'items': [
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ],
      }),
    );
    const indicator = host.querySelector<HTMLElement>('[data-slot=segmented-indicator]');
    const chosen = host.querySelectorAll<HTMLElement>('[role=radio]')[1];
    expect(indicator).not.toBeNull();
    expect(indicator!.classList.contains('bg-foreground')).toBe(true);
    expect(chosen.classList.contains('text-background')).toBe(true);
    expect(indicator!.style.translate).toBe(`${chosen.offsetLeft}px 0`);
  });
});
