// @vitest-environment happy-dom
// A Status property's editor lists its options under their groups (To do, In progress, Done), each group in the
// board's order, rather than one flat list where each row's group name read like the option (audit F33). The
// editor is the standard 520 dialog, not a sheet forced to 448 with width classes (audit U56).
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Id } from '../convex/_generated/dataModel';
import type { Property } from '../shared/databases';

const update = vi.fn(async (_args: { databaseId: string; properties?: Property[] }) => null);
vi.mock('../src/backend/react', () => ({
  useQuery: () => undefined,
  useMutation: () => update,
  useConvex: () => ({ query: async () => ({}) }),
}));

const { PropertyEditor } = await import('../src/databases/PropertyEditor');
const { dialogWidth } = await import('../src/components/ui/dialog');

// Saved out of group order, with one option from before groups existed and one whose group the editor does not
// know (an agent may write one): both count as To do.
const stage: Property = {
  id: 'p_stage',
  name: 'Stage',
  type: 'status',
  settings: {
    options: [
      { id: 'o_shipped', name: 'Shipped', color: '#3b82f6', group: 'done' },
      { id: 'o_backlog', name: 'Backlog', color: '#6b7280', group: 'todo' },
      { id: 'o_building', name: 'Building', color: '#f59e0b', group: 'in_progress' },
      { id: 'o_blocked', name: 'Blocked', color: '#ef4444' },
      { id: 'o_odd', name: 'Odd', color: '#6b7280', group: '' as unknown as 'todo' },
    ],
  },
};
const properties: Property[] = [{ id: 'title', name: 'Name', type: 'title' }, stage];

let root: Root;
let host: HTMLDivElement;

const settle = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

async function click(el: Element | undefined | null) {
  expect(el, 'element to click').toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
  await settle();
}

const groups = () => [...document.querySelectorAll<HTMLElement>('section[aria-label="Options"] [role="group"]')];
const group = (label: string) => groups().find((g) => g.getAttribute('aria-label') === label)!;
/** The option names a group lists, top to bottom. */
const names = (label: string) =>
  [...group(label).querySelectorAll<HTMLInputElement>('input[aria-label="Option name"]')].map((i) => i.value);
const byLabel = (label: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
const buttonIn = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text);

async function editStage() {
  await act(async () => {
    root.render(
      createElement(PropertyEditor, {
        databaseId: 'db1' as Id<'databases'>,
        properties,
        open: true,
        onOpenChange: () => {},
      }),
    );
  });
  await settle();
  await click(byLabel('Edit Stage, Status'));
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

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

test('a status lists its options under To do, In progress and Done', async () => {
  await editStage();
  expect(groups().map((g) => g.getAttribute('aria-label'))).toEqual(['To do', 'In progress', 'Done']);
  expect(names('To do')).toEqual(['Backlog', 'Blocked', 'Odd']);
  expect(names('In progress')).toEqual(['Building']);
  expect(names('Done')).toEqual(['Shipped']);
});

test('saving keeps the options in the order they came, so no board column moves', async () => {
  await editStage();
  await click(buttonIn(document.body, 'Save property'));
  expect(update).toHaveBeenCalledTimes(1);
  const saved = update.mock.calls[0][0].properties!.find((p) => p.id === 'p_stage')!;
  expect(saved.settings?.options?.map((o) => o.id)).toEqual(['o_shipped', 'o_backlog', 'o_building', 'o_blocked', 'o_odd']);
});

test('Add option in a group adds the option to that group', async () => {
  await editStage();
  await click(buttonIn(group('Done'), 'Add option'));
  expect(names('Done')).toEqual(['Shipped', 'New option']);
  expect(names('To do')).toEqual(['Backlog', 'Blocked', 'Odd']);
  await click(buttonIn(document.body, 'Save property'));
  const saved = update.mock.calls[0][0].properties!.find((p) => p.id === 'p_stage')!;
  expect(saved.settings?.options?.at(-1)).toMatchObject({ name: 'New option', group: 'done' });
});

test('Up and Down move an option within its group only', async () => {
  await editStage();
  // Shipped, saved before Backlog, is in another group.
  expect(byLabel('Move Backlog up')?.disabled).toBe(true);
  expect(byLabel('Move Odd down')?.disabled).toBe(true);
  // Up skips Building, saved between them in another group.
  await click(byLabel('Move Blocked up'));
  expect(names('To do')).toEqual(['Blocked', 'Backlog', 'Odd']);
  expect(names('In progress')).toEqual(['Building']);
  await click(buttonIn(document.body, 'Save property'));
  const saved = update.mock.calls[0][0].properties!.find((p) => p.id === 'p_stage')!;
  expect(saved.settings?.options?.map((o) => o.id)).toEqual(['o_shipped', 'o_blocked', 'o_backlog', 'o_building', 'o_odd']);
});

test('the editor is the 520 dialog, with no width classes of its own', async () => {
  await editStage();
  const dialog = document.querySelector<HTMLElement>('[data-slot="dialog-content"]');
  expect(dialog).toBeTruthy();
  expect(dialog!.classList.contains(dialogWidth.md)).toBe(true);
  expect(document.querySelector('[data-slot="sheet-content"]')).toBeNull();
  expect(dialog!.className).not.toMatch(/max-w-(lg|md)\b/);
});
