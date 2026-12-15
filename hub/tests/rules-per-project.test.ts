// @vitest-environment happy-dom
// Project settings > Rules: going from one project's rules to another's keeps the tab mounted. A draft typed in the
// first project, with its pending autosave, used to stay in the editor and save into the second project's rules.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';

const save = vi.fn(async (_args: { projectId?: string; text: string }) => 1);
const rules: Record<string, { text: string }> = {
  p1: { text: 'Project one rules' },
  p2: { text: 'Project two rules' },
};

vi.mock('../src/backend/react', () => ({
  useQuery: (_fn: unknown, args: { projectId?: string }) => {
    const r = args.projectId ? rules[args.projectId] : undefined;
    if (!r) return undefined;
    // Both projects start at revision 0, as every new page does, so the revision check alone cannot tell them apart.
    return { text: r.text, revision: 0, canEdit: true, review: { maxRounds: 2, blocking: [], custom: false } };
  },
  useMutation: () => save,
  useConvex: () => ({}),
}));

const { ProjectRulesTab, RULES_IDLE_MS } = await import('../src/rules/WorkingRules');

const workspace = {
  workspace: { _id: 'w1', name: 'Verify' },
  me: { role: 'owner' },
  projects: [],
  channels: [],
  folders: [],
} as unknown as WorkspaceData;

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  save.mockClear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function show(projectId: string) {
  await act(() =>
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(
          WorkspaceContext,
          { value: workspace },
          createElement(ProjectRulesTab, { projectId: projectId as never, name: projectId }),
        ),
      ),
    ),
  );
  return host.querySelector<HTMLTextAreaElement>('textarea')!;
}

test("a draft typed in one project's rules does not follow to the next project", async () => {
  const first = await show('p1');
  expect(first.value).toBe('Project one rules');
  await act(async () => {
    first.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(first, 'Only for project one');
    first.dispatchEvent(new Event('input', { bubbles: true }));
  });

  // Back or Forward to the other project's settings, before the autosave fires.
  const second = await show('p2');
  expect(second.value).toBe('Project two rules');
  await act(async () => {
    vi.advanceTimersByTime(RULES_IDLE_MS * 2);
  });
  expect(save).not.toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p2', text: 'Only for project one' }));
  expect(save).not.toHaveBeenCalled();
});

test('a draft still saves itself in its own project', async () => {
  const field = await show('p1');
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, 'Only for project one');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    vi.advanceTimersByTime(RULES_IDLE_MS);
  });
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: 'p1', text: 'Only for project one', expectedRevision: 0 }),
  );
});
