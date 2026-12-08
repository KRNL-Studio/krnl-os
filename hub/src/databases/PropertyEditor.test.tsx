// @vitest-environment happy-dom
// Adding a Formula property: the editor shows Result: Text, so the property it saves says Text too. Before,
// the draft had no result type and the server refused it with "Choose a formula result type".
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Id } from '../../convex/_generated/dataModel';
import type { Property } from '../../shared/databases';
import { PropertyEditor } from './PropertyEditor';

// One mock stands in for every mutation. A conversion page with no cursor ends the convert loop.
const update = vi.fn(async (_args: { databaseId: string; properties?: Property[]; property?: Property }) => ({
  cursor: null,
  cleared: 0,
}));

vi.mock('convex/react', () => ({
  useQuery: () => undefined,
  useMutation: () => update,
  useConvex: () => ({ query: async () => ({}) }),
}));

let root: Root;
let host: HTMLDivElement;

const settle = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.trim() === text);

const choice = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (el) => el.querySelector('.font-medium')?.textContent?.trim() === label,
  );

async function click(el: Element | undefined | null) {
  expect(el, 'element to click').toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
  await settle();
}

async function type(el: Element | undefined | null, value: string) {
  const field = el as HTMLTextAreaElement;
  expect(field, 'field').toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const properties: Property[] = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'p_points', name: 'Points', type: 'number' },
  { id: 'p_notes', name: 'Notes', type: 'text' },
];

// As a view's Add property does: the sheet opens on choosing a type.
async function newFormula() {
  for (const open of [false, true])
    await act(async () => {
      root.render(
        <PropertyEditor
          databaseId={'db1' as Id<'databases'>}
          properties={properties}
          open={open}
          onOpenChange={() => {}}
          startNew
        />,
      );
    });
  await settle();
  await click(choice('Formula'));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  update.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

test('Add property saves a formula with the default result type', async () => {
  await newFormula();
  expect(document.querySelector('[aria-label="Formula result type"]')?.textContent).toContain('Text');
  await type(document.querySelector('[aria-label="Formula expression"]'), 'prop("Points") * 2');
  await click(button('Add property'));
  expect(update).toHaveBeenCalledTimes(1);
  const sent = update.mock.calls[0][0].properties!;
  const saved = sent[sent.length - 1];
  expect(saved).toMatchObject({
    type: 'formula',
    settings: { formula: { expression: 'prop("Points") * 2', resultType: 'text' } },
  });
});

// The regression test: before the fix, Add property was enabled here and the server refused the property.
test('a formula with no expression yet cannot be added, and says why', async () => {
  await newFormula();
  expect(button('Add property')?.disabled).toBe(true);
  expect(document.body.textContent).toContain('Write an expression to save this property.');
  await click(button('Add property'));
  expect(update).not.toHaveBeenCalled();
});

test('the hint is tied to the expression field while it is empty', async () => {
  await newFormula();
  const field = document.querySelector<HTMLTextAreaElement>('[aria-label="Formula expression"]')!;
  const hint = document.getElementById(field.getAttribute('aria-describedby') ?? '');
  expect(hint?.textContent).toContain('Write an expression to save this property.');
});

test('changing an existing property to Formula saves it with the default result type', async () => {
  await act(async () => {
    root.render(
      <PropertyEditor databaseId={'db1' as Id<'databases'>} properties={properties} open onOpenChange={() => {}} />,
    );
  });
  await settle();
  await click(document.querySelector('[aria-label="Edit Notes, Text"]'));
  await click(button('Change type'));
  await click(choice('Formula'));
  expect(button('Save property')?.disabled).toBe(true);
  await type(document.querySelector('[aria-label="Formula expression"]'), 'prop("Points") * 2');
  await click(button('Save property'));
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0][0].property).toMatchObject({
    id: 'p_notes',
    type: 'formula',
    settings: { formula: { expression: 'prop("Points") * 2', resultType: 'text' } },
  });
});
