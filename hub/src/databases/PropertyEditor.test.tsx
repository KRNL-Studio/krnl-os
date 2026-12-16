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

// Hosted unless a test says the workspace is the desktop's Local home.
const place = vi.hoisted((): { locality: 'hosted' | 'local' } => ({ locality: 'hosted' }));
vi.mock('@/shell/locality', async (original) => ({
  ...(await original<object>()),
  useLocality: () => place.locality,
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
  const prototype = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const properties: Property[] = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'p_points', name: 'Points', type: 'number' },
  { id: 'p_notes', name: 'Notes', type: 'text' },
];

// As a view's Add property does: the sheet opens on choosing a type.
async function newProperty(type: string, existing = properties) {
  for (const open of [false, true])
    await act(async () => {
      root.render(
        <PropertyEditor
          databaseId={'db1' as Id<'databases'>}
          properties={existing}
          open={open}
          onOpenChange={() => {}}
          startNew
        />,
      );
    });
  await settle();
  await click(choice(type));
}
const newFormula = () => newProperty('Formula');
const nameField = () => document.querySelector<HTMLInputElement>('[aria-label="Property name"]')!;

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
  place.locality = 'hosted';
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

// A second property added without renaming used to take the same default name, and the server refused it.
test('a new property takes a default name no other property has', async () => {
  await newProperty('Number', [...properties, { id: 'p_new', name: 'New property', type: 'text' }]);
  expect(nameField().value).toBe('New property 2');
  expect(button('Add property')?.disabled).toBe(false);
  await click(button('Add property'));
  const sent = update.mock.calls[0][0].properties!;
  expect(sent[sent.length - 1]).toMatchObject({ name: 'New property 2', type: 'number' });
});

test('a name another property has shows its error at the name field, and cannot be added', async () => {
  await newProperty('Number');
  await type(nameField(), 'points');
  expect(nameField().getAttribute('aria-invalid')).toBe('true');
  const error = document.getElementById(nameField().getAttribute('aria-describedby') ?? '');
  expect(error?.textContent).toBe('Another property is called “Points”. Choose a different name.');
  expect(button('Add property')?.disabled).toBe(true);
  await type(nameField(), 'Points left');
  expect(nameField().getAttribute('aria-invalid')).toBe('false');
  expect(button('Add property')?.disabled).toBe(false);
});

test('a formula that names a missing property shows why and cannot be added', async () => {
  await newFormula();
  await type(document.querySelector('[aria-label="Formula expression"]'), 'prop("Nope") * 2');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('No property is called “Nope”.');
  expect(button('Add property')?.disabled).toBe(true);
  // The preview has nothing to show yet, and does not claim the database has no rows.
  expect(document.body.textContent).not.toContain('No rows yet.');
  expect(document.body.textContent).toContain('Values show here once the expression works.');
  await click(button('Add property'));
  expect(update).not.toHaveBeenCalled();
});

test('a formula that does not parse cannot be added', async () => {
  await newFormula();
  await type(document.querySelector('[aria-label="Formula expression"]'), 'prop("Points") *');
  expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  expect(button('Add property')?.disabled).toBe(true);
});

test('a relation cannot be added until a database is chosen, and the field says so', async () => {
  await newProperty('Relation');
  expect(button('Add property')?.disabled).toBe(true);
  // The reason sits under the field and is read with it, so Add being off is not a silent dead end.
  const field = document.querySelector('[aria-label="Relation database"]');
  const line = document.getElementById(field?.getAttribute('aria-describedby') ?? '');
  expect(line?.textContent).toBe('Choose a database');
});

// A Local home has one person and no members, so "a person or agent" there means you or an agent.
test.each([
  ['hosted', 'A person or agent in KRNL OS'],
  ['local', 'You or an agent'],
] as const)('in a %s workspace the Person type reads "%s"', async (locality, hint) => {
  place.locality = locality;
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
  expect(choice('Person')?.textContent).toBe(`Person${hint}`);
});
