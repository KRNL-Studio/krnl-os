// @vitest-environment happy-dom
// The parts of a page that show one day always show the same one, and a day pressed on in a chart is that day.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { IntelligentUiPage } from '../IntelligentUiPage';
import { createStaticDataSource } from '../resolve';
import type { UiBlock, UiPageSpecV1 } from '../schema';

const data = createStaticDataSource([
  {
    id: 'days',
    name: 'Days',
    properties: [
      { id: 'name', name: 'Name', type: 'title' },
      { id: 'day', name: 'Day', type: 'date' },
      { id: 'water', name: 'Water', type: 'number' },
      { id: 'slept', name: 'Slept', type: 'date' },
    ],
    rows: [
      { id: 'r1', values: { day: { start: '2026-12-10' }, water: 2, slept: { start: '2026-12-09T23:00', end: '2026-12-10T07:00' } } },
      { id: 'r2', values: { day: { start: '2026-12-09' }, water: 7, slept: { start: '2026-12-08T22:00', end: '2026-12-09T04:00' } } },
    ],
  },
]);
const log: UiBlock = { type: 'log_block', id: 'log', title: 'The day', databaseId: 'days', datePropertyId: 'day', entries: [{ propertyId: 'water', most: 8 }] };
const clock: UiBlock = { type: 'time_view', id: 'clock', title: 'The night', databaseId: 'days', shows: 'day', datePropertyId: 'slept' };
const chart: UiBlock = {
  type: 'chart_block',
  id: 'chart',
  title: 'Each day',
  databaseId: 'days',
  chartType: 'weeks',
  groupByPropertyId: 'day',
  valuePropertyId: 'water',
  aggregation: 'sum',
  format: 'number',
};

let root: Root;
let host: HTMLDivElement;
const show = (...children: UiBlock[]) => {
  const spec: UiPageSpecV1 = { specVersion: 1, id: 'p', title: 'P', root: { type: 'stack', id: 'root', children } };
  return act(async () => root.render(<IntelligentUiPage spec={spec} data={data} context={{ today: '2026-12-10', locale: 'en-IN' }} onExecuteAction={async () => {}} />));
};
const press = (label: string) => act(async () => host.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click());

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

test('the day before on one part is the day before on all of them, and nothing is after today', async () => {
  await show(log, clock);
  expect(host.textContent).toContain('8 h');
  expect(host.querySelector('li b')!.textContent).toBe('2');
  expect([...host.querySelectorAll<HTMLButtonElement>('[aria-label="The day after"]')].every((b) => b.disabled)).toBe(true);
  await press('The day before');
  expect(host.querySelector('li b')!.textContent).toBe('7');
  expect(host.textContent).toContain('6 h');
  expect(host.textContent.match(/Yesterday/g)).toHaveLength(2);
  await press('The day after');
  expect(host.querySelector('li b')!.textContent).toBe('2');
});

test('a day pressed in the squares of a chart is the day the other parts show', async () => {
  await show(chart, log);
  const squares = host.querySelector('[role="slider"][aria-label="Each day"]')!;
  const key = (name: string) => act(async () => squares.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true })));
  expect(squares.getAttribute('aria-valuetext')).toBe('10 Dec: 2');
  await key('ArrowUp');
  await key('Enter');
  expect(host.querySelector('li b')!.textContent).toBe('7');
  expect(host.textContent).toContain('Yesterday');
});

test('a chart is read by keyboard one step at a time, or from end to end', async () => {
  await show(chart);
  const squares = host.querySelector('[role="slider"][aria-label="Each day"]')!;
  const key = async (name: string) => {
    await act(async () => squares.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true })));
    return [squares.getAttribute('aria-valuenow'), squares.getAttribute('aria-valuetext')];
  };
  const last = squares.getAttribute('aria-valuemax');
  expect((await key('Home'))[0]).toBe('0');
  expect((await key('ArrowUp'))[0]).toBe('0');
  expect(await key('End')).toEqual([last, '10 Dec: 2']);
  expect((await key('ArrowUp'))[1]).toBe('9 Dec: 7');
});
