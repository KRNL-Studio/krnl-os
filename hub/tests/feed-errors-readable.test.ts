// @vitest-environment happy-dom
// A refusal from the server reaches the person as its sentence, not as the JSON the error carries.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ConvexError } from 'convex/values';

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
const refused = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../src/backend/react', () => ({
  useMutation: () => refused.fn,
  useQuery: () => ({
    canManage: true,
    canRetryHere: true,
    repos: [
      { githubRepoId: 'g1', fullName: 'krnl/site', mode: 'pulls', defaultBranch: 'main', waiting: 0, stopped: 2 },
    ],
  }),
}));

const { GitHubFeeds } = await import('../src/releases/GitHubFeeds');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

test('Send again shows the server’s sentence when it is refused', async () => {
  refused.fn.mockRejectedValue(new ConvexError({ code: 'bad_request', message: 'Turn one off first.' }));
  const wc = { current: { productId: 'p1', name: 'Site' }, linkedProducts: [], product: { repository: 'krnl/site' } };
  await act(() =>
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(GitHubFeeds, {
          wc: wc as never,
          projectId: 'pr1' as never,
          changelog: '/c',
          open: true,
          onOpenChange: () => {},
        }),
      ),
    ),
  );
  const button = document.querySelector<HTMLElement>('[aria-label="Send again from krnl/site"]');
  expect(button).not.toBeNull();
  await act(async () => button!.click());
  expect(toast.error).toHaveBeenCalledWith('Turn one off first.');
});
