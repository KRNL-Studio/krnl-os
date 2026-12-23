// @vitest-environment happy-dom
// Held runs: releasing the last run on a later page steps back to the page before it, instead of leaving an empty
// section with only a Previous button.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

type Page = { runs: Record<string, unknown>[]; cursor: string | null };
const pages = vi.hoisted(() => new Map<string | undefined, Page>());
vi.mock('../src/backend/react', () => ({
  useQuery: (_ref: unknown, args: { cursor?: string }) => pages.get(args.cursor),
  useMutation: () => vi.fn(),
}));
vi.mock('../src/shell/workspace', () => ({ useWorkspace: () => ({ projects: [] }) }));

const { HeldRuns } = await import('../src/agents/DeviceRunLimits');
const { TooltipProvider } = await import('../src/components/ui/tooltip');

const run = (id: string) => ({
  runId: id,
  keyId: 'k1',
  device: 'Studio Mac',
  agent: `Agent ${id}`,
  startedBy: 'Rohan',
  status: 'ended',
  heardAt: Date.now(),
});

let root: ReturnType<typeof createRoot>;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

const draw = () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root.render(createElement(TooltipProvider, null, createElement(HeldRuns, { workspaceId: 'w1' as never }))));
  return host;
};

test('releasing the last run on a later page goes back to the page before it', () => {
  pages.set(undefined, { runs: [run('a'), run('b')], cursor: 'c2' });
  pages.set('c2', { runs: [run('c')], cursor: null });
  const host = draw();
  const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name);
  act(() => button('Next')!.click());
  expect(host.textContent).toContain('Agent c');
  // The owner releases run c: the second page comes back empty.
  pages.set('c2', { runs: [], cursor: null });
  act(() => root.render(createElement(TooltipProvider, null, createElement(HeldRuns, { workspaceId: 'w1' as never }))));
  expect(host.textContent).toContain('Agent a');
  expect(button('Previous')).toBeUndefined();
});

test('an empty later page that has a cursor stays, so later pages can still be reached', () => {
  // The server read a full batch of runs on devices this person cannot release: no rows, and a cursor past them.
  pages.set(undefined, { runs: [run('a')], cursor: 'c2' });
  pages.set('c2', { runs: [], cursor: 'c3' });
  pages.set('c3', { runs: [run('d')], cursor: null });
  const host = draw();
  const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name);
  act(() => button('Next')!.click());
  expect(button('Previous')).toBeDefined();
  act(() => button('Next')!.click());
  expect(host.textContent).toContain('Agent d');
});
