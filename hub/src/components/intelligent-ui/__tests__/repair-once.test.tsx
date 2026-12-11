// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { RepairBindingCard } from '../blocks/RepairBindingCard';
import type { BrokenBinding } from '../resolve';

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const broken: BrokenBinding = {
  blockId: 'kpi',
  path: ['propertyIds', 0],
  role: 'Value',
  reason: 'property_missing',
  databaseId: 'db',
  databaseName: 'Expenses',
  propertyId: 'p_gone',
  replacements: [
    { propertyId: 'p_amount', name: 'Amount' },
    { propertyId: 'p_total', name: 'Total' },
  ],
} as BrokenBinding;

const button = () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Use this property')!;

test('a double click on Use this property saves the repair once', async () => {
  let finish!: () => void;
  const onRepair = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  await act(async () => root.render(<RepairBindingCard broken={[broken]} onRepair={onRepair} />));

  await act(async () => {
    button().click();
    button().click();
  });
  expect(onRepair).toHaveBeenCalledTimes(1);
  expect(button().disabled).toBe(true);

  // Once the save ends, the button works again (a failed save can be tried once more).
  await act(async () => finish());
  expect(button().disabled).toBe(false);
  await act(async () => button().click());
  expect(onRepair).toHaveBeenCalledTimes(2);
});
