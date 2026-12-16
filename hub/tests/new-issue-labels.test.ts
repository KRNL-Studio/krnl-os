// @vitest-environment happy-dom
// New issue takes labels (audit F39). They are one chip in the dialog's row of property chips, so adding one never
// reflows the row (F44): the chip opens a field where a label is typed and added with Enter, above the labels picked,
// each with its own button to take it off. They go with the create call. Enter in the label field adds the label and
// does not create the issue; ⌘↵ creates it, with a label still being typed.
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
const screen = vi.hoisted(() => ({ mobile: false }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => screen.mobile }));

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
  localStorage.clear();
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
  screen.mobile = false;
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const titleField = () => document.querySelector<HTMLInputElement>('#issue-title')!;
const labelsChip = () => document.querySelector<HTMLButtonElement>('button[aria-label^="Labels: "]')!;
const labelField = () =>
  document.querySelector<HTMLInputElement>('input[aria-label="Add label, up to 30 characters"]')!;
const removeButton = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="Remove label ${label}"]`);
/** The labels as the chip shows them, and as the open field lists them with their remove buttons. */
const chips = () => {
  const shown = labelsChip().textContent === 'Labels' ? [] : labelsChip().textContent!.split(', ');
  const listed = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label^="Remove label "]')].map((b) =>
    b.getAttribute('aria-label')!.slice('Remove label '.length),
  );
  expect(listed).toEqual(shown);
  return shown;
};

async function openLabels() {
  if (labelField()) return;
  await act(async () => labelsChip().click());
  expect(labelField()).not.toBeNull();
}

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
  await openLabels();
  await type(labelField(), value);
  await enter(labelField());
}

test('labels picked in New issue go with the create call, a typed one included', async () => {
  await type(titleField(), 'Fix the sign-in loop');
  // One chip, whatever is picked: no field of its own in the row.
  expect(labelsChip().textContent).toBe('Labels');
  expect(labelField()).toBeNull();

  await addLabel(' Bug ');
  // Kept as the server keeps it, and Enter here added a label rather than creating the issue.
  expect(chips()).toEqual(['bug']);
  expect(labelField().value).toBe('');
  expect(create).not.toHaveBeenCalled();

  // The same label in other capitals is not added twice.
  await addLabel('BUG');
  expect(chips()).toEqual(['bug']);

  // A label still being typed when the issue is created goes with it, ⌘↵ in the label field creating it.
  await type(labelField(), 'ui');
  await enter(labelField(), { metaKey: true });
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

test('past two labels the chip shows a count, so it keeps near one width; its name still says them all', async () => {
  await addLabel('docs');
  await addLabel('urgent');
  await addLabel('launch');
  expect(labelsChip().textContent).toBe('docs, urgent +1');
  expect(labelsChip().getAttribute('aria-label')).toBe('Labels: docs, urgent, launch. Change labels');
});

test('at ten labels the field gives way to a line that says what is full', async () => {
  for (let i = 1; i <= 10; i++) await addLabel(`l${i}`);
  expect(labelField()).toBeNull();
  expect(document.body.textContent).toContain('10 labels at most');
});

test("an issue's page adds labels with the same control, a small Add label that keeps its size on a phone", async () => {
  const { LabelsChip } = await import('../src/issues/LabelsChip');
  const onLabels = vi.fn();
  const { useState } = await import('react');
  function Page() {
    const [typed, setTyped] = useState('');
    return createElement(LabelsChip, { look: 'add', labels: ['bug'], label: typed, onLabel: setTyped, onLabels });
  }
  await act(async () => root.render(createElement(Page)));
  // Named by the words it shows, so "Add label" said to voice control finds it (WCAG 2.5.3).
  const add = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Add label')!;
  expect(add).toBeTruthy();
  expect(add.hasAttribute('aria-label')).toBe(false);
  // A property value's 28 px trigger, as Status and Priority beside it.
  expect(add.className).toContain('h-7');
  // A button, not a bare field, so a phone's 16 px field rule never makes it grow.
  expect(document.querySelector('input')).toBeNull();
  await act(async () => add.click());
  await type(labelField(), 'ui');
  await enter(labelField());
  expect(onLabels).toHaveBeenCalledWith(['bug', 'ui']);
  // The page uses it in place of its own field.
  const { readFileSync } = await import('node:fs');
  const page = readFileSync(`${process.cwd()}/src/issues/IssueDetail.tsx`, 'utf8');
  expect(page).toContain('<LabelsChip');
  expect(page).not.toContain('placeholder="Add label"');
});

test('on a phone the chips have a 32 px face that reaches 44 px, and the heading clears the close', async () => {
  const classes = (sel: string) => document.querySelector(sel)!.className.split(/\s+/);
  // On a computer: the 24 px chips, close together, and the heading's usual room.
  expect(classes('[data-slot=issue-chips]')).toContain('gap-1.5');
  expect(classes('[data-slot=issue-chips]')).not.toContain('[&>button]:h-8');
  expect(classes('[data-slot=dialog-header]')).toEqual(expect.arrayContaining(['pt-5', 'pr-12']));
  screen.mobile = true;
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
  // Every chip is a direct button of the row, so the row's phone rules reach them all (Folder shows only where the
  // project has folders).
  const row = document.querySelector('[data-slot=issue-chips]')!;
  expect(row.children.length).toBeGreaterThanOrEqual(5);
  expect([...row.children].every((c) => c.tagName === 'BUTTON')).toBe(true);
  expect(classes('[data-slot=issue-chips]')).toEqual(
    expect.arrayContaining([
      'gap-x-2',
      'gap-y-3',
      '[&>button]:h-8',
      '[&>button]:min-h-0',
      '[&>button]:after:absolute',
      '[&>button]:after:-inset-y-1.5',
    ]),
  );
  // 13 px down, on the close's line; 52 px of room on the right, over the sheet's 36 px.
  expect(classes('[data-slot=dialog-header]')).toEqual(expect.arrayContaining(['pt-3.25', 'pr-13!']));
  // The phone rules live with the dialog, not in mobile.css, which other screens share.
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(`${process.cwd()}/src/mobile.css`, 'utf8');
  expect(css).not.toMatch(/issue-chips|new-issue-header|issue-draft-offer/);
});
