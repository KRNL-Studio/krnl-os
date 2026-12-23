// @vitest-environment happy-dom
// The table's Forms panel stood blank whenever the table had a form: its choice of form got its options a moment
// after the panel opened, and the menu then asked for a choice nobody had made.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { OptionSelect, type SelectOption } from './OptionSelect';

let root: Root;
let host: HTMLDivElement;
const chosen = vi.fn<(value: string) => void>();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  chosen.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const show = (value: string, options: SelectOption[]) =>
  act(async () => root.render(<OptionSelect aria-label="Form" value={value} options={options} onChange={chosen} />));

const trigger = () => host.querySelector<HTMLElement>('[data-slot="select-trigger"]')!;
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="select-item"]')];

test('options that arrive late choose nothing by themselves', async () => {
  await show('', [{ value: 'new', label: 'New form' }]);
  // Focus is what builds the menu, and a panel gives it to its first control.
  await act(async () => trigger().focus());
  await vi.waitFor(() => expect(rows()).toHaveLength(1));
  await show('', [
    { value: 'f1', label: 'Ask us' },
    { value: 'new', label: 'New form' },
  ]);
  await vi.waitFor(() => expect(rows()).toHaveLength(2));
  await act(async () => {});
  expect(chosen).not.toHaveBeenCalled();
});

test('an empty value is a choice like any other', async () => {
  await show('a', [
    { value: '', label: 'No total' },
    { value: 'a', label: 'Sum' },
  ]);
  await act(async () => trigger().click());
  await vi.waitFor(() => expect(rows()).toHaveLength(2));
  await act(async () => rows()[0].click());
  await vi.waitFor(() => expect(chosen).toHaveBeenCalledWith(''));
});
