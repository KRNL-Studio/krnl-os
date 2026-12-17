// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

// Create lands on the new project's page. Its code loads lazily, so the dialog asks for it as it opens: fetched
// only once the project existed, the old page stayed on screen for seconds after the dialog closed on a slow link.
const prefetchProject = vi.fn();
vi.mock('../src/lib/prefetch', () => ({ prefetchProject }));
vi.mock('../src/backend/react', () => ({ useMutation: () => vi.fn() }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({ workspace: { _id: 'w', name: 'Studio' }, projects: [], folders: [], me: { role: 'owner' } }),
}));

const { NewProjectDialog } = await import('../src/shell/NewProjectDialog');

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

const dialog = (open: boolean) =>
  createElement(MemoryRouter, null, createElement(NewProjectDialog, { open, onOpenChange: () => {} }));

test('New project starts loading the project page as it opens, not after Create', () => {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root!.render(dialog(false)));
  expect(prefetchProject).not.toHaveBeenCalled();
  act(() => root!.render(dialog(true)));
  expect(prefetchProject).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain('New project');
});
