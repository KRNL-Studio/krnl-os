// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

const phone = vi.hoisted(() => ({ on: false }));
vi.mock('../src/backend/react', () => ({ useMutation: () => vi.fn(), useQuery: () => undefined }));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => phone.on }));
vi.mock('../src/shell/workspace', () => ({ useWorkspace: () => ({ projects: [] }) }));

const { InboxRow } = await import('../src/inbox/Rows');
const { List } = await import('../src/components/ui/list-row');
type Item = import('../src/inbox/actions').Item;
type Actions = import('../src/inbox/model').Actions;

const item = (id: string, kind: string) =>
  ({ n: { _id: id, kind, title: `Title ${id}`, _creationTime: Date.now() }, source: { key: id, name: id } }) as unknown as Item;
const acts = { open: vi.fn(), read: vi.fn(), done: vi.fn(), snooze: vi.fn(), wake: vi.fn() } as unknown as Actions;

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

const draw = (items: Item[]) => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() =>
    root!.render(
      createElement(List, { 'aria-label': 'Rows', 'density': 'two-line', 'columns': ['24px'], 'trailingColumns': ['40px'] }, [
        createElement(InboxRow, { key: 'r', items, mode: 'open', act: acts, current: true }),
      ]),
    ),
  );
  return host;
};

test('on a desktop a row offers Snooze and Mark done on hover, and Answer only when it waits', () => {
  phone.on = false;
  let host = draw([item('a', 'mention')]);
  expect(host.querySelector('[data-slot=row-attention]')?.textContent).not.toContain('Answer');
  expect(host.querySelector('[aria-label="Mark done: Title a"]')).not.toBeNull();
  act(() => root?.unmount());
  host = draw([item('q', 'question')]);
  expect(host.querySelector('[data-slot=row-attention]')?.textContent).toContain('Answer');
  expect(host.querySelector('[data-slot=waiting-dot]')).not.toBeNull();
});

// On a phone the attention slot takes the time's place on the current row, so a row with nothing to answer must
// not have one, or its time would vanish for an empty slot.
test('on a phone the current row keeps its time unless it waits, where Answer takes its place', () => {
  phone.on = true;
  let host = draw([item('a', 'mention')]);
  expect(host.querySelector('[data-slot=row-attention]')).toBeNull();
  expect(host.querySelector('[data-slot=row-trailing]')).not.toBeNull();
  act(() => root?.unmount());
  host = draw([item('q', 'question')]);
  const slot = host.querySelector('[data-slot=row-attention]');
  expect(slot?.textContent).toBe('Answer');
  expect(host.querySelector('[aria-label^="Mark done:"]')).toBeNull();
});

// A row's time ages while the inbox stays open. It used to keep the time of the last render, so "5m" stayed "5m".
test('a row time ages while the inbox stays open', async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 11, 9, 0, 0) });
  try {
    phone.on = false;
    const host = draw([item('a', 'mention')]);
    const trailing = () => host.querySelector('[data-slot=row-trailing]')?.textContent;
    expect(trailing()).toContain('just now');
    await act(async () => {
      vi.advanceTimersByTime(5 * 60_000);
    });
    expect(trailing()).toContain('5m');
  } finally {
    act(() => root?.unmount());
    root = undefined;
    vi.useRealTimers();
  }
});
