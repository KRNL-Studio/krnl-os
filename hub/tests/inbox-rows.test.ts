// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

const phone = vi.hoisted(() => ({ on: false }));
vi.mock('../src/backend/react', () => ({ useMutation: () => vi.fn(), useQuery: () => undefined }));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => phone.on }));
vi.mock('../src/shell/workspace', () => ({ useWorkspace: () => ({ workspace: { _id: 'w1', name: 'Studio' }, projects: [{ project: { _id: 'p1', name: 'Harbour' } }], me: { name: 'Sam Lee' } }) }));

const { InboxRow } = await import('../src/inbox/Rows');
const { clock } = await import('../src/lib/dates');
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

const opened = vi.fn();
const draw = (items: Item[], onExpandedChange?: (expanded: boolean) => void, review?: import('../src/inbox/reviews').Review, position?: number) => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() =>
    root!.render(
      createElement(List, { 'aria-label': 'Rows', 'density': 'two-line', 'columns': ['24px'], 'trailingColumns': ['40px'] }, [
        createElement(InboxRow, { key: 'r', items, mode: 'open', act: acts, current: true, onOpen: opened, onExpandedChange, review, position }),
      ]),
    ),
  );
  return host;
};

test('on a desktop a row can be done with on hover, and says which row its controls are on', () => {
  phone.on = false;
  let host = draw([item('a', 'mention')]);
  expect(host.querySelector('[aria-label="Done with: Title a"]')).not.toBeNull();
  expect(host.querySelector('[aria-label="Actions for Title a"]')).not.toBeNull();
  expect(host.querySelector('[data-slot=waiting-dot]')).toBeNull();
  act(() => root?.unmount());
  host = draw([item('q', 'question')]);
  expect(host.querySelector('[data-slot=waiting-dot]')).not.toBeNull();
});

test('a row that shares its title says which one it is, and only to who hears it', () => {
  const host = draw([item('a', 'mention')], undefined, undefined, 3);
  const title = host.querySelector('[data-slot=row-title-text]')!;
  expect(title.textContent).toBe('Title a, item 3');
  expect(title.querySelector('.sr-only')?.textContent).toBe(', item 3');
});

test('a group says how many more it has, and shows them without opening', () => {
  phone.on = false;
  const expand = vi.fn();
  const host = draw([item('a', 'mention'), item('b', 'mention')], expand);
  const toggle = host.querySelector<HTMLButtonElement>('[aria-label="+1 more from a"]')!;
  expect(toggle.textContent).toBe('1');
  act(() => toggle.click());
  expect(expand).toHaveBeenCalledWith(true);
  expect(opened).not.toHaveBeenCalled();
});

test('a phone row is its words and its time, with nothing to press by mistake', () => {
  phone.on = true;
  const host = draw([item('a', 'mention')]);
  expect(host.querySelector('[data-slot=row-attention]')).toBeNull();
  expect(host.querySelector('[data-slot=row-title-text]')?.textContent).toBe('Title a');
  expect(host.querySelector('[data-slot=row-description]')?.textContent).toBe('a, ' + clock(Date.now()));
});

// A row's time ages while the inbox stays open. It used to keep the time of the last render.
test('the time of a row becomes Yesterday while the inbox stays open', async () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 11, 23, 58) });
  try {
    phone.on = false;
    const host = draw([item('a', 'mention')]);
    const description = () => host.querySelector('[data-slot=row-description]')?.textContent;
    expect(description()).toContain('23:58');
    await act(async () => {
      vi.advanceTimersByTime(5 * 60_000);
    });
    expect(description()).toContain('Yesterday');
  } finally {
    act(() => root?.unmount());
    root = undefined;
    vi.useRealTimers();
  }
});

test('a row leads with the words, and says where they were said', () => {
  phone.on = false;
  const row = { ...item('q', 'question'), projectId: 'p1' } as Item;
  row.n.preview = '@Sam Lee, which venue should we book?';
  row.actor = { name: 'Maya Wong', kind: 'human' } as Item['actor'];
  const host = draw([row]);
  expect(host.querySelector('[data-slot=row-title-text]')?.textContent).toBe('Which venue should we book?');
  expect(host.querySelector('[data-slot=row-description]')?.textContent).toMatch(/^Harbour, \d\d:\d\d$/);
});

test('work that waits to be looked at asks as a question', () => {
  phone.on = false;
  const host = draw([item('r', 'comment')], undefined, { issueId: 'i1', title: 'Sharper pictures' } as never);
  expect(host.querySelector('[data-slot=row-title-text]')?.textContent).toBe('Sharper pictures is ready. Does it look right?');
  expect(host.querySelector('[data-slot=waiting-dot]')).not.toBeNull();
});
