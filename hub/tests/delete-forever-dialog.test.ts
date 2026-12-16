// @vitest-environment happy-dom
// Deleting for good, one thing or several: what the question says, and what it asks for. A project or a database asks
// for its name to be typed; an issue, like anything else, is a plain confirm (spec 3.11). Archiving is suggested only
// where it is still a choice.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const backend = vi.hoisted(() => ({
  preview: undefined as unknown,
  many: undefined as unknown,
  remove: vi.fn(async () => ({ done: true })),
  removeMany: vi.fn(async () => ({ done: 2, skipped: [], going: 0 })),
}));
vi.mock('../src/backend/react', () => ({
  useQuery: (ref: FunctionReference<'query'>) =>
    getFunctionName(ref) === 'deleteForever:whatGoesMany' ? backend.many : backend.preview,
  useMutation: (ref: FunctionReference<'mutation'>) =>
    getFunctionName(ref) === 'deleteForever:removeMany' ? backend.removeMany : backend.remove,
}));

const { DeleteForeverDialog } = await import('../src/components/DeleteForeverDialog');
const { DeleteManyDialog } = await import('../src/components/DeleteManyDialog');

const preview = (more: object = {}) => ({
  name: 'Write the launch checklist',
  goes: [],
  files: 0,
  more: false,
  pages: [],
  stays: [],
  ...more,
});

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  backend.preview = preview();
  backend.many = undefined;
  backend.remove.mockClear();
  backend.removeMany.mockClear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const description = () => document.querySelector('[data-slot="dialog-description"]')?.textContent;
// The only field the question can have is the name to type.
const nameField = () => document.querySelector<HTMLInputElement>('[data-slot="dialog-content"] input');
const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement | undefined;
const text = () => document.body.textContent ?? '';

async function ask(kind: string, more: { archived?: boolean } = {}) {
  await act(() =>
    root.render(
      createElement(DeleteForeverDialog, {
        target: { kind, id: 'x1' } as never,
        open: true,
        onOpenChange: () => {},
        ...more,
      }),
    ),
  );
}

async function type(value: string) {
  await act(() => {
    const field = nameField()!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submit() {
  await act(async () => {
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

test('an issue is not offered an archive it does not have', async () => {
  await ask('issue');
  expect(description()).toBe('This cannot be undone.');
});

test('a doc is reminded that archiving can be undone', async () => {
  await ask('doc');
  expect(description()).toBe('This cannot be undone. Archiving can, if you are not sure.');
});

test('a doc deleted from an Archive view is not told to archive it', async () => {
  await ask('doc', { archived: true });
  expect(description()).toBe('This cannot be undone.');
});

test('an issue is a plain confirm: no name to type, and Delete forever sends the name the server gave', async () => {
  backend.preview = undefined;
  await ask('issue');
  // Nothing to press while the count loads, and Cancel is there from the start.
  expect(button('Delete forever')).toBeUndefined();
  expect(button('Cancel')).toBeDefined();

  backend.preview = preview({ name: 'KS-12', stays: ['Chat messages about it stay in their channels.'] });
  await ask('issue');
  expect(nameField()).toBeNull();
  expect(text()).not.toContain('to confirm');
  expect(button('Delete forever')?.disabled).toBe(false);

  await submit();
  expect(backend.remove).toHaveBeenCalledTimes(1);
  expect(backend.remove).toHaveBeenCalledWith({ target: { kind: 'issue', id: 'x1' }, confirm: 'KS-12' });
});

test.each(['project', 'database'])('a %s still asks for its name to be typed', async (kind) => {
  backend.preview = preview({ name: 'Spare' });
  await ask(kind);
  expect(nameField()).not.toBeNull();
  expect(text()).toContain('Type Spare to confirm');
  expect(button('Delete forever')?.disabled).toBe(true);

  await submit();
  expect(backend.remove).not.toHaveBeenCalled();

  await type('Spare');
  expect(button('Delete forever')?.disabled).toBe(false);
  await submit();
  expect(backend.remove).toHaveBeenCalledWith({ target: { kind, id: 'x1' }, confirm: 'Spare' });
});

test('with nothing else to go, it says only the thing itself is deleted', async () => {
  backend.preview = preview({ name: 'KS-12' });
  await ask('issue');
  expect(text()).toContain('Only “KS-12” itself is deleted.');
  expect(text()).not.toContain('What goes with it');
  expect(text()).not.toContain('Nothing else');
});

test('what goes with it is listed under Also deleted', async () => {
  backend.preview = preview({ name: 'Launch plan', goes: [{ count: 3, words: 'pages' }], files: 1 });
  await ask('doc');
  expect(text()).toContain('Also deleted');
  expect(text()).toContain('3 pages');
  expect(text()).toContain('1 file');
  expect(text()).not.toContain('itself is deleted');
});

async function askMany(more: { archived?: boolean } = {}) {
  backend.many = {
    items: [
      { id: 'd1', name: 'Old brief' },
      { id: 'b1', name: 'Old map' },
    ],
    goes: [],
    files: 0,
    more: false,
  };
  await act(() =>
    root.render(
      createElement(DeleteManyDialog, {
        workspaceId: 'w1' as never,
        targets: [
          { kind: 'doc', id: 'd1' },
          { kind: 'board', id: 'b1' },
        ] as never,
        nameOf: () => 'One',
        open: true,
        onOpenChange: () => {},
        ...more,
      }),
    ),
  );
}

test('several things that are not archived are reminded that archiving can be undone', async () => {
  await askMany();
  expect(description()).toBe('This cannot be undone. Archiving can, if you are not sure.');
});

test('several things in an Archive view are not told to archive them', async () => {
  await askMany({ archived: true });
  expect(description()).toBe('This cannot be undone.');
  expect(text()).not.toContain('Archiving can');
});
