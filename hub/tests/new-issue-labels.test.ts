// @vitest-environment happy-dom
// New issue takes labels (audit F39). They sit in the dialog's row of property chips, as on the issue page: typed,
// added with Enter, taken off with their own button, and sent with the create call. Enter in the label field adds
// the label and does not create the issue; ⌘↵ creates it, with a label still being typed.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import type { Perms } from '../src/shell/access';
import type { Id } from '../convex/_generated/dataModel';

const create = vi.hoisted(() =>
  vi.fn<(args: Record<string, unknown>) => Promise<{ id: string; key: string }>>(async () => ({
    id: 'i1',
    key: 'LAU-1',
  })),
);
vi.mock('../src/backend/react', () => ({
  useQuery: () => undefined,
  useMutation: () => create,
  useAction: () => vi.fn(),
  useConvex: () => ({ refresh: vi.fn() }),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));

const { NewIssueDialog } = await import('../src/issues/NewIssue');

const FULL: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const workspace = {
  workspace: { _id: 'w1', name: 'Verify', color: '#888888' },
  me: { _id: 'm1', kind: 'human', role: 'owner' },
  perms: FULL,
  projects: [{ project: { _id: 'p1', name: 'Launch', color: '#4f46e5' }, perms: FULL }],
  channels: [],
  folders: [],
} as unknown as WorkspaceData;

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  create.mockClear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(() =>
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(
          WorkspaceContext,
          { value: workspace },
          createElement(NewIssueDialog, { projectId: 'p1' as Id<'projects'>, open: true, onOpenChange: () => {} }),
        ),
      ),
    ),
  );
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const titleField = () => document.querySelector<HTMLInputElement>('#issue-title')!;
const labelField = () =>
  document.querySelector<HTMLInputElement>('input[aria-label="Add label, up to 30 characters"]')!;
const removeButton = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="Remove label ${label}"]`);
const chips = () =>
  [...document.querySelectorAll<HTMLButtonElement>('button[aria-label^="Remove label "]')].map((b) => b.textContent);

async function type(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function enter(field: HTMLInputElement, init: KeyboardEventInit = {}) {
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }));
  });
}

async function addLabel(value: string) {
  await type(labelField(), value);
  await enter(labelField());
}

test('labels picked in New issue go with the create call, a typed one included', async () => {
  await type(titleField(), 'Fix the sign-in loop');
  expect(labelField()).not.toBeNull();

  await addLabel(' Bug ');
  // Kept as the server keeps it, and Enter here added a label rather than creating the issue.
  expect(chips()).toEqual(['bug']);
  expect(labelField().value).toBe('');
  expect(create).not.toHaveBeenCalled();

  // The same label in other capitals is not added twice.
  await addLabel('BUG');
  expect(chips()).toEqual(['bug']);

  // A label still being typed when the issue is created goes with it.
  await type(labelField(), 'ui');
  await enter(titleField(), { metaKey: true });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).toMatchObject({
    projectId: 'p1',
    title: 'Fix the sign-in loop',
    labels: ['bug', 'ui'],
  });
});

test('a label taken off before creating is not sent', async () => {
  await type(titleField(), 'Write the launch checklist');
  await addLabel('docs');
  await addLabel('urgent');
  expect(chips()).toEqual(['docs', 'urgent']);

  await act(async () => removeButton('docs')!.click());
  expect(chips()).toEqual(['urgent']);

  await enter(titleField(), { metaKey: true });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0].labels).toEqual(['urgent']);
});

test('an issue made without labels sends none', async () => {
  await type(titleField(), 'Tidy the backlog');
  await enter(titleField(), { metaKey: true });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0].labels).toBeUndefined();
});
