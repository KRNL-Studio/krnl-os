// @vitest-environment happy-dom
// Adding rows from a page: a new row belongs in the list it was added from, and an empty app asks for its first row where the rows will be.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { toast } from 'sonner';
import { filled, firstOf, placesOf, startsWith } from '../adds';
import { IntelligentUiPage } from '../IntelligentUiPage';
import { createStaticDataSource, type UiProperty } from '../resolve';
import type { UiAction, UiBlock, UiFilter, UiPageSpecV1 } from '../schema';

const options = (...ids: string[]) => ({ options: ids.map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1), color: 'blue' })) });
const properties: UiProperty[] = [
  { id: 'name', name: 'Name', type: 'title' },
  { id: 'step', name: 'Step', type: 'status', settings: options('new', 'talking', 'won') },
  { id: 'from', name: 'From', type: 'select', settings: options('referral', 'website') },
  { id: 'tags', name: 'Tags', type: 'multi_select', settings: options('big') },
  { id: 'paid', name: 'Paid', type: 'checkbox' },
  { id: 'due', name: 'Due', type: 'date' },
  { id: 'worth', name: 'Worth', type: 'number' },
  { id: 'late', name: 'Late', type: 'formula', settings: { formula: { expression: 'true', resultType: 'checkbox' } } },
];

describe('what a new row starts with', () => {
  const starts = (filter?: UiFilter) => startsWith(filter, properties, '2026-12-10');
  test('what the list is of', () => {
    expect(starts()).toEqual({});
    expect(starts({ propertyId: 'from', op: 'equals', value: 'referral' })).toEqual({ from: 'referral' });
    expect(starts({ propertyId: 'step', op: 'any_of', value: ['talking', 'new'] })).toEqual({ step: 'talking' });
    expect(starts({ propertyId: 'tags', op: 'contains', value: 'big' })).toEqual({ tags: ['big'] });
    expect(starts({ propertyId: 'paid', op: 'is_checked' })).toEqual({ paid: true });
    expect(starts({ propertyId: 'due', op: 'in_current_month' })).toEqual({ due: { start: '2026-12-10' } });
    // One of several ways to be in it is enough.
    expect(starts({ op: 'or', filters: [{ propertyId: 'due', op: 'before_today' }, { propertyId: 'step', op: 'not_equals', value: 'won' }] })).toEqual({});
    expect(starts({ op: 'and', filters: [{ propertyId: 'paid', op: 'is_unchecked' }, { propertyId: 'step', op: 'none_of', value: ['won'] }, { propertyId: 'from', op: 'equals', value: 'website' }] })).toEqual({ from: 'website' });
  });

  test('a list a new row could not be in has no way to add one', () => {
    for (const filter of [
      { propertyId: 'due', op: 'before_today' },
      { propertyId: 'worth', op: 'gt', value: 100 },
      { propertyId: 'late', op: 'is_unchecked' },
      { propertyId: 'name', op: 'contains', value: 'a' },
      { propertyId: 'gone', op: 'empty' },
      { op: 'or', filters: [{ propertyId: 'due', op: 'before_today' }, { propertyId: 'worth', op: 'gt', value: 1 }] },
      { op: 'and', filters: [{ propertyId: 'paid', op: 'is_checked' }, { propertyId: 'due', op: 'before_today' }] },
    ] as UiFilter[])
      expect(starts(filter), JSON.stringify(filter)).toBeNull();
  });
});

test('a button writes the day it is pressed, and leaves the rest as it is', () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 10, 9, 30) });
  expect(filled({ due: { start: '@today' }, at: { start: '@now' }, on: { start: '2026-01-02', end: '2026-01-03' }, name: '@today', tags: ['big'], paid: true, worth: null }, '2026-12-10')).toEqual({
    due: { start: '2026-12-10' },
    at: { start: '2026-12-10T09:30:00.000Z' },
    on: { start: '2026-01-02', end: '2026-01-03' },
    name: '@today',
    tags: ['big'],
    paid: true,
    worth: null,
  });
  vi.useRealTimers();
});

const button = (id: string, databaseId = 'deals'): UiBlock => ({ type: 'action_button', id, label: 'Add a deal', action: { type: 'db_row_create', databaseId } });
const list: UiBlock = { type: 'list_view', id: 'list', title: 'From referrals', databaseId: 'deals', filter: { propertyId: 'from', op: 'equals', value: 'referral' } };
const board: UiBlock = { type: 'board_view', id: 'board', title: 'Every deal', databaseId: 'deals', groupByPropertyId: 'step', cardPropertyIds: [] };

test('a table asks for its first row in the first block that would show it, unless a day is filled in there', () => {
  const log: UiBlock = { type: 'log_block', id: 'log', databaseId: 'days', datePropertyId: 'day', entries: [{ propertyId: 'x' }] };
  const inner: UiBlock = { type: 'tabs', id: 'tabs', tabs: [{ id: 't', label: 'T', children: [{ type: 'data_table', id: 'inside', databaseId: 'other', propertyIds: ['name'] }] }] };
  const places = placesOf([{ type: 'grid', id: 'g', columns: 2, children: [board, list] }, button('b'), log, { type: 'data_table', id: 'days', databaseId: 'days', propertyIds: ['x'] }, inner]);
  expect([...places.keys()]).toEqual(['deals']);
  const deals = places.get('deals')!;
  expect(deals).toMatchObject({ blocks: [{ id: 'board' }, { id: 'list' }], button: { id: 'b' } });
  expect(firstOf(deals, properties, '2026-12-10')).toBe('board');
  const late = { id: 'late', filter: { propertyId: 'due', op: 'before_today' } as const };
  expect(firstOf({ blocks: [late, ...deals.blocks] }, properties, '2026-12-10')).toBe('board');
  expect(firstOf({ blocks: [late] }, properties, '2026-12-10')).toBe('late');
});

describe('on the page', () => {
  let root: Root;
  let host: HTMLDivElement;
  let asked: UiAction[];
  const show = (rows: Record<string, unknown>[], blocks: UiBlock[], can = true) => {
    const spec: UiPageSpecV1 = { specVersion: 1, id: 'p', title: 'Deals', root: { type: 'stack', id: 'root', children: blocks } };
    const data = createStaticDataSource([{ id: 'deals', name: 'Deals', properties, rows: rows.map((values, i) => ({ id: `r${i}`, values: values as never })) }]);
    return act(async () =>
      root.render(
        <MemoryRouter>
          <IntelligentUiPage spec={spec} data={data} context={{ today: '2026-12-10', locale: 'en-IN' }} onExecuteAction={can ? (action) => void asked.push(action) : undefined} onOpenRow={() => {}} />
        </MemoryRouter>,
      ),
    );
  };
  const block = (id: string) => host.querySelector<HTMLElement>(`[data-block-id="${id}"]`)!;
  const named = (name: string) => [...host.querySelectorAll('button')].filter((b) => (b.getAttribute('aria-label') ?? b.textContent) === name);

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    asked = [];
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  test('a list adds a row of its own kind, and a board one for its first lane', async () => {
    await show([{ name: 'One', step: 'won' }], [board, list]);
    for (const add of named('Add to Deals')) await act(async () => add.click());
    expect(asked).toEqual([
      { type: 'db_row_create', databaseId: 'deals', values: { step: 'new' } },
      { type: 'db_row_create', databaseId: 'deals', values: { from: 'referral' } },
    ]);
  });

  test("while a table is empty the page's button stands in the first block of its rows, and once", async () => {
    await show([], [board, list, button('add')]);
    expect(named('Add a deal')).toHaveLength(1);
    expect(block('board').contains(named('Add a deal')[0])).toBe(true);
    await show([{ name: 'One' }], [board, list, button('add')]);
    expect(named('Add a deal')).toHaveLength(1);
    expect(block('board').contains(named('Add a deal')[0])).toBe(false);
  });

  test('a page with no button of its own asks for the first one all the same', async () => {
    await show([], [list, board]);
    expect(block('list').textContent).toContain('Add to Deals');
    await act(async () => block('list').querySelector<HTMLElement>('button:not([aria-label])')!.click());
    expect(asked).toEqual([{ type: 'db_row_create', databaseId: 'deals', values: { from: 'referral' } }]);
  });

  test('a row is dealt with in one press, and Undo puts back what was there', async () => {
    const due: UiBlock = { type: 'list_view', id: 'due', title: 'Due', databaseId: 'deals', press: { label: 'Paid', values: { paid: true, due: { start: '@today' } } } };
    await show([{ name: 'Rent', due: { start: '2026-12-01' } }, { name: 'Gas', paid: true, due: { start: '2026-12-10' } }], [due]);
    // What is paid already has a tick in place of the button.
    expect(named('Paid: Gas')).toHaveLength(0);
    expect(block('due').querySelectorAll('[role="img"][aria-label="Paid"]')).toHaveLength(1);
    await act(async () => named('Paid: Rent')[0].click());
    expect(asked).toEqual([{ type: 'db_row_update', databaseId: 'deals', rowId: 'r0', values: { paid: true, due: { start: '2026-12-10' } } }]);
    const toasts = toast.getToasts().filter((t) => 'title' in t && t.title === 'Paid: Rent');
    expect(toasts).toHaveLength(1);
    const { action } = toasts[0] as unknown as { action: { label: string; onClick: () => void } };
    expect(action.label).toBe('Undo');
    await act(async () => action.onClick());
    expect(asked[1]).toEqual({ type: 'db_row_update', databaseId: 'deals', rowId: 'r0', values: { paid: null, due: { start: '2026-12-01' } } });
    toast.dismiss();
  });

  test('a section of one part with no name is that part, with its name and its words', async () => {
    const section: UiBlock = { type: 'section', id: 's', title: 'Who came to us', description: 'By referral.', children: [{ ...list, title: undefined }] };
    await show([{ name: 'One', from: 'referral' }], [section]);
    expect([...host.querySelectorAll('h2, h3')].map((h) => h.textContent)).toEqual(['Who came to us']);
    expect(block('list').textContent).toContain('By referral.');
    expect(host.querySelector('[data-ui-block="section"]')).toBeNull();
    // Two parts have a heading over them both.
    await show([{ name: 'One', from: 'referral' }], [{ ...section, children: [...section.children, board] }]);
    expect(host.querySelector('[data-ui-block="section"] > header')?.textContent).toBe('Who came to usBy referral.');
  });

  test('someone who cannot change it sees no way to', async () => {
    await show([], [board, list], false);
    expect(host.querySelectorAll('button')).toHaveLength(0);
  });
});
