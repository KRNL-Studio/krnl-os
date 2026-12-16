// @vitest-environment happy-dom
// Deleting for good, one thing or several: what the question says, and what it asks for. A project or a database asks
// for its name to be typed; an issue, like anything else, is a plain confirm (spec 3.11). Archiving is suggested only
// where it is still a choice. The question is plain (audit F47): its title, one sentence, and a line naming what goes
// with it only when anything does. An issue has no archive, so its question is not "forever".
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { toast } from 'sonner';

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

async function ask(kind: string, more: { archived?: boolean; subject?: string; subIssues?: number } = {}) {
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

test('an issue is a plain confirm: no name to type, and Delete sends the name the server gave', async () => {
  backend.preview = undefined;
  await ask('issue');
  // Nothing to press while the count loads, and Cancel is there from the start.
  expect(button('Delete')).toBeUndefined();
  expect(button('Cancel')).toBeDefined();

  backend.preview = preview({ name: 'KS-12', stays: ['Chat messages about it stay in their channels.'] });
  await ask('issue');
  expect(nameField()).toBeNull();
  expect(text()).not.toContain('to confirm');
  expect(button('Delete')?.disabled).toBe(false);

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

const question = () => document.querySelector('[data-slot="dialog-content"]')?.textContent;

test('one issue with nothing else to go is asked plainly: its key, one sentence, Cancel and Delete', async () => {
  backend.preview = preview({ name: 'KS-12', stays: ['Chat messages about it stay in their channels.'] });
  await ask('issue');
  expect(document.querySelector('[data-slot="dialog-title"]')?.textContent).toBe('Delete KS-12?');
  expect(question()).toBe('Delete KS-12?This cannot be undone.CancelDelete');
  expect(text()).not.toContain('forever');
  expect(text()).not.toContain('itself is deleted');
});

test('an issue with sub-issues and nothing else going says they stay; one with none does not', async () => {
  backend.preview = preview({ name: 'KS-12', stays: ['Chat messages about it stay in their channels.'] });
  await ask('issue', { subIssues: 3 });
  expect(text()).toContain('Its 3 sub-issues stay as issues of their own.');
  // The chat line is still no warning, so it stays out of a question with nothing else going.
  expect(text()).not.toContain('Chat messages');
  await ask('issue', { subIssues: 1 });
  expect(text()).toContain('Its sub-issue stays as an issue of its own.');
  await ask('issue', { subIssues: 0 });
  expect(text()).not.toContain('sub-issue');
});

test('an issue with sub-issues and comments says both what goes and that they stay', async () => {
  backend.preview = preview({
    name: 'KS-12',
    goes: [{ count: 4, words: 'comments and changes' }],
    stays: ['Chat messages about it stay in their channels.'],
  });
  await ask('issue', { subIssues: 2 });
  expect(text()).toContain('Also deleted: 4 comments and changes.');
  expect(text()).toContain('Its 2 sub-issues stay as issues of their own.');
  expect(text()).toContain('Chat messages about it stay in their channels.');
  await ask('issue', { subIssues: 0 });
  expect(text()).not.toContain('sub-issue');
});

test('an issue with comments and files names them in one line, then what stays', async () => {
  backend.preview = preview({
    name: 'KS-12',
    goes: [{ count: 4, words: 'comments and changes' }],
    files: 2,
    stays: ['Chat messages about it stay in their channels.'],
  });
  await ask('issue');
  expect(text()).toContain('Also deleted: 4 comments and changes, and 2 files.');
  expect(text()).toContain('Chat messages about it stay in their channels.');
});

test('a page from the Archive still says forever, and names what goes with it in one line', async () => {
  backend.preview = preview({
    name: 'Launch plan',
    goes: [
      { count: 3, words: 'pages' },
      { count: 1, words: 'board' },
    ],
    files: 1,
  });
  await ask('doc', { archived: true });
  expect(document.querySelector('[data-slot="dialog-title"]')?.textContent).toBe('Delete “Launch plan” forever?');
  expect(text()).toContain('Also deleted: 3 pages, 1 board and 1 file.');
  expect(button('Delete forever')).toBeDefined();
  expect(text()).not.toContain('itself is deleted');
});

test('a count that stopped early ends "and more", so no one count reads as the one that is "at least"', async () => {
  backend.preview = preview({ name: 'Launch', goes: [{ count: 500, words: 'issues' }], more: true });
  await ask('project', { archived: true });
  expect(text()).toContain('Also deleted: 500 issues and more.');
  backend.preview = preview({
    name: 'Launch',
    goes: [
      { count: 500, words: 'issues' },
      { count: 3, words: 'pages' },
    ],
    more: true,
  });
  await ask('project', { archived: true });
  expect(text()).toContain('Also deleted: 500 issues, 3 pages and more.');
  expect(text()).not.toContain('at least');
});

test('an issue is asked for by its key and its title', async () => {
  backend.preview = preview({ name: 'KS-12' });
  await ask('issue', { subject: 'Fix the sign-in loop' });
  expect(document.querySelector('[data-slot="dialog-title"]')?.textContent).toBe(
    'Delete KS-12 “Fix the sign-in loop”?',
  );
  // The key is still what confirms it, as both backends check.
  await submit();
  expect(backend.remove).toHaveBeenCalledWith({ target: { kind: 'issue', id: 'x1' }, confirm: 'KS-12' });
});

test('what stays is said for anything but an issue, even when nothing else goes', async () => {
  backend.preview = preview({ name: 'Launch', stays: ['The GitHub installation stays connected.'] });
  await ask('project', { archived: true });
  expect(text()).toContain('The GitHub installation stays connected.');
  expect(text()).not.toContain('Also deleted');
});

test('pages beneath a page are named, and a delete that stopped part way says what is left', async () => {
  backend.preview = preview({
    name: 'Launch plan',
    goes: [{ count: 2, words: 'pages' }],
    pages: ['Venue', 'Press'],
    deleting: true,
  });
  await ask('doc', { archived: true });
  expect(text()).toContain('Left to delete: 2 pages.');
  expect(text()).toContain('Pages beneath it include “Venue”, “Press”.');
});

test('an issue deleted says so in a sentence', async () => {
  const success = vi.spyOn(toast, 'success');
  backend.preview = preview({ name: 'KS-12' });
  await ask('issue');
  await submit();
  await vi.waitFor(() => expect(success).toHaveBeenCalledWith('KS-12 is deleted'));
  success.mockRestore();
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
