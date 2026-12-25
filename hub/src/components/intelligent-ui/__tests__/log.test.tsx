// @vitest-environment happy-dom
// Today's row, filled in on the page: presses close together are one write, and a new day never gets two rows.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { IntelligentUiPage } from '../IntelligentUiPage';
import { createStaticDataSource } from '../resolve';
import type { UiAction, UiPageSpecV1 } from '../schema';

const context = { today: '2026-12-10', locale: 'en-IN' as const };
const spec: UiPageSpecV1 = {
  specVersion: 1,
  id: 'day',
  title: 'Day',
  root: { type: 'log_block', id: 'log', title: 'Today', databaseId: 'days', datePropertyId: 'day', entries: [{ propertyId: 'water', most: 8 }, { propertyId: 'walked' }] },
};
const days = (rows: { id: string; values: Record<string, unknown> }[]) =>
  createStaticDataSource([
    {
      id: 'days',
      name: 'Days',
      properties: [
        { id: 'name', name: 'Name', type: 'title' },
        { id: 'day', name: 'Day', type: 'date' },
        { id: 'water', name: 'Water', type: 'number' },
        { id: 'walked', name: 'Walked', type: 'checkbox' },
      ],
      rows: rows as never,
    },
  ]);

let root: Root;
let host: HTMLDivElement;
let asked: { action: UiAction; done: () => void }[];
const act1 = (action: UiAction) => new Promise<void>((done) => asked.push({ action, done }));
const show = (rows: Parameters<typeof days>[0]) => act(async () => root.render(<IntelligentUiPage spec={spec} data={days(rows)} context={context} onExecuteAction={act1} />));
const press = (label: string) => act(async () => host.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click());
const later = () => act(async () => vi.advanceTimersByTime(400));
const water = () => host.querySelector('li b')!.textContent;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  asked = [];
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('three presses are shown at once and written once, in a row for the day', async () => {
  await show([]);
  expect(water()).toBe('Not yet');
  for (let i = 0; i < 3; i++) await press('More, Water');
  expect(water()).toBe('3');
  expect(asked).toEqual([]);
  await later();
  expect(asked.map((a) => a.action)).toEqual([{ type: 'db_row_create', databaseId: 'days', values: { name: '10 Dec 2026', day: { start: '2026-12-10' }, water: 3 } }]);
});

test('what is pressed while the row is made waits for it, and goes into it', async () => {
  await show([]);
  await press('More, Water');
  await later();
  await press('More, Water');
  await later();
  await act(async () => asked[0].done());
  // Made, but not here yet: a second row would be wrong.
  expect(asked).toHaveLength(1);
  expect(water()).toBe('2');
  await show([{ id: 'r1', values: { name: '10 Dec 2026', day: { start: '2026-12-10' }, water: 1 } }]);
  expect(asked[1].action).toEqual({ type: 'db_row_update', databaseId: 'days', rowId: 'r1', values: { water: 2 } });
  expect(water()).toBe('2');
});

test("once it is written the core's word is shown, also when someone else changed it", async () => {
  await show([{ id: 'r1', values: { day: { start: '2026-12-10' }, water: 1 } }]);
  await press('More, Water');
  await later();
  await act(async () => asked[0].done());
  expect(water()).toBe('2');
  await show([{ id: 'r1', values: { day: { start: '2026-12-10' }, water: 6 } }]);
  expect(water()).toBe('6');
});

test('leaving the page writes what was still waiting', async () => {
  await show([{ id: 'r1', values: { day: { start: '2026-12-10' }, water: 1 } }]);
  await press('More, Water');
  await act(async () => root.render(null));
  expect(asked.map((a) => a.action)).toEqual([{ type: 'db_row_update', databaseId: 'days', rowId: 'r1', values: { water: 2 } }]);
});
