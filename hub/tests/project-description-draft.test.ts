// @vitest-environment happy-dom
// A project's description draft stays with its project. Going from one project's overview to another's keeps
// the Description mounted; "Add description" on the second must open empty, not with the first's text, and
// blurring it must not save the first project's description onto the second.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const update = vi.fn(() => Promise.resolve());
vi.mock('../src/backend/react', () => ({ useMutation: () => update, useQuery: () => undefined }));

const { Description } = await import('../src/shell/ProjectLine');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  update.mockClear();
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const project = (id: string, description?: string) => ({ _id: id, name: id, description }) as never;
const show = (p: unknown, editing: boolean) =>
  act(() =>
    root.render(createElement(Description, { project: p as never, canManage: true, editing, onEditing: () => {} })),
  );

test('adding a description to another project starts empty and saves nothing from the first', async () => {
  await show(project('a', 'Ship the desktop app'), false);
  await show(project('b'), true);
  const field = document.querySelector('textarea')!;
  expect(field.value).toBe('');
  await act(async () => {
    field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
  expect(update).not.toHaveBeenCalled();
});
