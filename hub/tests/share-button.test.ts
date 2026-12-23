// @vitest-environment happy-dom
// What the Share button on a project says and does: how many others are in it, and nothing at all where there is no one to share with.
import { act, createElement as h, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';

const at = vi.hoisted(() => ({ local: false, people: [] as { you: boolean }[], asked: [] as unknown[] }));
vi.mock('../src/shell/locality', () => ({ useLocality: () => (at.local ? 'local' : 'hosted') }));
vi.mock('../src/lib/lazyPages', () => ({ Share: () => 'the window' }));
vi.mock('../src/appPages/useOptionalQuery', () => ({
  useOptionalQuery: (_: unknown, args: unknown) => (at.asked.push(args), args === 'skip' ? { status: 'loading' } : { status: 'ok', value: { people: at.people } }),
}));
const { useShare } = await import('../src/shell/useShare');

function Cover() {
  const { label, share, window } = useShare({ _id: 'p1' } as never);
  return h(Fragment, null, share && h('button', { onClick: share }, label), window);
}
let root: ReturnType<typeof createRoot>;
const host = document.createElement('div');
async function show(next: Partial<typeof at>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(at, { local: false, people: [], asked: [] }, next);
  root = createRoot(host);
  await act(() => root.render(h(Cover)));
}
afterEach(async () => {
  await act(() => root.unmount());
  vi.unstubAllGlobals();
});

test('it counts the others in the project, not you', async () => {
  await show({ people: [{ you: true }, { you: false }, { you: false }] });
  expect(host.textContent).toBe('Shared with 2');
  await act(() => host.querySelector('button')!.click());
  expect(host.textContent).toContain('the window');
});

test('with only you there it offers to share', async () => {
  await show({ people: [{ you: true }] });
  expect(host.textContent).toBe('Share');
});

test('a local workspace has no one to share with, and asks nothing', async () => {
  await show({ local: true });
  expect(host.innerHTML).toBe('');
  expect(at.asked).toEqual(['skip']);
});
