// @vitest-environment happy-dom
// An option's colour swatches are a radio group: one Tab stop, the chosen swatch, and the arrows move between them.
// Before, all ten swatches were Tab stops and the arrows did nothing.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('convex/react', () => ({
  useQuery: () => undefined,
  useMutation: () => vi.fn(),
  useConvex: () => ({ query: async () => ({}) }),
}));

const { ColourPicker } = await import('./PropertyEditor');
const { OPTION_COLOURS } = await import('./presentation');

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

const radios = () => [...document.querySelectorAll<HTMLElement>('[role="radio"]')];
const press = (key: string) =>
  act(async () => {
    document.querySelector('[role="radiogroup"]')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });

test('the option colour swatches are one Tab stop, and the arrows move focus without picking', async () => {
  const onPick = vi.fn();
  await act(async () =>
    root.render(createElement(ColourPicker, { name: 'Done', value: OPTION_COLOURS[2].hex, onPick })),
  );
  await act(async () => {
    host.querySelector<HTMLElement>('[aria-expanded]')!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(radios()).toHaveLength(OPTION_COLOURS.length);
  // Only the chosen swatch takes Tab.
  expect(radios().map((r) => r.tabIndex)).toEqual(OPTION_COLOURS.map((_, i) => (i === 2 ? 0 : -1)));

  await act(async () => radios()[2].focus());
  await press('ArrowRight');
  expect(document.activeElement).toBe(radios()[3]);
  // Down is the same column, one row on (five to a row).
  await press('ArrowDown');
  expect(document.activeElement).toBe(radios()[8]);
  await press('ArrowDown');
  expect(document.activeElement).toBe(radios()[8]);
  await press('Home');
  expect(document.activeElement).toBe(radios()[0]);
  await press('End');
  expect(document.activeElement).toBe(radios()[OPTION_COLOURS.length - 1]);
  // Moving is not picking: the popover stays open until Enter, Space or a click.
  expect(onPick).not.toHaveBeenCalled();
});
