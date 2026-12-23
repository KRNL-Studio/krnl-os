// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

// Making a project lands on its page. That page's code loads lazily, so New project asks for it as it opens: fetched
// only once the project existed, the old page stayed on screen for seconds on a slow link.
const prefetchProject = vi.fn();
vi.mock('../src/lib/prefetch', () => ({ prefetchProject }));
vi.mock('../src/backend/react', () => ({ useMutation: () => vi.fn() }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({ workspace: { _id: 'w', name: 'Studio' }, projects: [], folders: [], me: { role: 'owner' } }),
}));

const { NewProject } = await import('../src/start/NewProject');

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

test('New project starts loading the project page as it opens, not once the project is made', () => {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root!.render(createElement(MemoryRouter, null, createElement(NewProject))));
  expect(prefetchProject).toHaveBeenCalledTimes(1);
  expect(document.querySelector('h1')?.textContent).toBe('New project');
});
