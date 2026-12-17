// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('../src/backend/react', () => ({ useMutation: () => vi.fn(), useQuery: () => undefined }));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));

const { greeting, groupBySource, isWaiting, shortAgo, when } = await import('../src/inbox/actions');
const { entryOf, rowMenu, rowsOf, stepCursor, QUICK_SNOOZE } = await import('../src/inbox/model');
const { badgeFromList } = await import('../src/shell/inboxBadge');
const { Greeting } = await import('../src/inbox/Inbox');
type Item = import('../src/inbox/actions').Item;
type Actions = import('../src/inbox/model').Actions;

const item = (id: string, source: string, extra: Record<string, unknown> = {}) =>
  ({ n: { _id: id, kind: 'mention', title: id, ...extra }, source: { key: source, name: source } }) as unknown as Item;

const fakeActs = (): Actions & Record<string, ReturnType<typeof vi.fn>> =>
  ({ open: vi.fn(), read: vi.fn(), done: vi.fn(), snooze: vi.fn(), wake: vi.fn() }) as never;

const ids = (menu: ReturnType<typeof rowMenu>) => menu.map((m) => ('id' in m ? m.id : '|'));

test('shortAgo counts minutes, hours and days, then gives the date', () => {
  const now = Date.UTC(2026, 11, 5, 12);
  expect(shortAgo(now - 20_000, now)).toBe('just now');
  expect(shortAgo(now + 60_000, now)).toBe('just now');
  expect(shortAgo(now - 5 * 60_000, now)).toBe('5m');
  expect(shortAgo(now - 3 * 3_600_000, now)).toBe('3h');
  expect(shortAgo(now - 2 * 86_400_000, now)).toBe('2d');
  expect(shortAgo(Date.UTC(2026, 11, 3, 12) - 6 * 86_400_000, now)).toMatch(/^\d{1,2} Nov$/);
  expect(shortAgo(Date.UTC(2025, 5, 1, 12), now)).toMatch(/2025$/);
  // Three letters for every month, whatever the browser's ICU (en-GB writes "Sept" on current ones).
  const late = new Date(2026, 11, 20, 12).getTime();
  expect(shortAgo(new Date(2026, 8, 3, 12).getTime(), late)).toBe('3 Sep');
  expect(shortAgo(new Date(2025, 8, 3, 12).getTime(), late)).toBe('3 Sep 2025');
});

test("when writes a 24-hour clock and the day first, whatever the browser's locale", () => {
  const now = new Date(2026, 11, 5, 9, 0).getTime();
  expect(when(new Date(2026, 11, 5, 14, 5).getTime(), now)).toBe('14:05');
  expect(when(new Date(2026, 11, 8, 9, 0).getTime(), now)).toBe('Tue, 09:00');
  expect(when(new Date(2026, 11, 14, 18, 30).getTime(), now)).toBe('Mon 14 Dec, 18:30');
  // Past times too: a session last month said only "Sun, 09:00", any Sunday at all.
  expect(when(new Date(2026, 11, 3, 9, 0).getTime(), now)).toBe('Thu, 09:00');
  expect(when(new Date(2026, 10, 1, 9, 0).getTime(), now)).toBe('Sun 1 Nov, 09:00');
  expect(when(new Date(2025, 10, 1, 9, 0).getTime(), now)).toBe('Sat 1 Nov 2025, 09:00');
});

test('greeting follows the hour', () => {
  expect(greeting(3)).toBe('Up late');
  expect(greeting(9)).toBe('Good morning');
  expect(greeting(14)).toBe('Good afternoon');
  expect(greeting(21)).toBe('Good evening');
});

test('only a question waits on the viewer', () => {
  expect(isWaiting(item('a', 's', { kind: 'question' }))).toBe(true);
  expect(isWaiting(item('b', 's'))).toBe(false);
});

test('stepCursor starts on the first row and stays inside the list', () => {
  expect(stepCursor(-1, 1, 0)).toBe(-1);
  expect(stepCursor(-1, 1, 3)).toBe(0);
  expect(stepCursor(-1, -1, 3)).toBe(0);
  expect(stepCursor(0, 1, 3)).toBe(1);
  expect(stepCursor(2, 1, 3)).toBe(2);
  expect(stepCursor(0, -1, 3)).toBe(0);
  // Rows marked done left: a cursor past the end is pulled back before it moves.
  expect(stepCursor(5, -1, 3)).toBe(1);
});

test('a group is one entry, and its rest shows under it only when open', () => {
  const groups = [[item('a', 'chat'), item('b', 'chat', { readAt: 1 })], [item('c', 'doc', { readAt: 1 })]];
  expect(entryOf(groups[0])).toEqual({ key: 'group:chat', ids: ['a', 'b'], unread: true });
  expect(entryOf(groups[1])).toEqual({ key: 'c', ids: ['c'], unread: false });
  expect(rowsOf(groups, new Set()).map((r) => r.key)).toEqual(['group:chat', 'c']);
  const open = rowsOf(groups, new Set(['group:chat']));
  expect(open.map((r) => [r.key, !!r.nested, !!r.entry])).toEqual([
    ['group:chat', false, true],
    ['group:chat/b', true, false],
    ['c', false, true],
  ]);
});

test('a row menu offers what its list allows', () => {
  const acts = fakeActs();
  const unread = [item('a', 's')];
  const read = [item('b', 's', { readAt: 1 })];
  expect(ids(rowMenu(unread, 'open', acts))).toEqual(['open', '|', 'done', 'snooze', 'read']);
  expect(ids(rowMenu(read, 'open', acts))).toEqual(['open', '|', 'done', 'snooze']);
  expect(ids(rowMenu(unread, 'snoozed', acts))).toEqual(['open', '|', 'wake', 'done']);
  expect(ids(rowMenu(read, 'done', acts))).toEqual(['open', '|', 'reopen']);
});

test('a group row menu shows or hides the rest, and its actions take the whole group', () => {
  const acts = fakeActs();
  const group = [item('a', 's'), item('b', 's'), item('c', 's')];
  const onExpandedChange = vi.fn();
  const menu = rowMenu(group, 'open', acts, { expanded: false, onExpandedChange });
  const expand = menu.find((m) => 'id' in m && m.id === 'expand') as { label: string; onSelect: () => void };
  expect(expand.label).toBe('Show 2 more');
  expand.onSelect();
  expect(onExpandedChange).toHaveBeenCalledWith(true);
  const less = rowMenu(group, 'open', acts, { expanded: true, onExpandedChange });
  expect(less.some((m) => 'label' in m && m.label === 'Show less')).toBe(true);

  (menu.find((m) => 'id' in m && m.id === 'done') as { onSelect: () => void }).onSelect();
  expect(acts.done).toHaveBeenCalledWith(group);
  const snooze = menu.find((m) => 'id' in m && m.id === 'snooze') as { items: { id: string; shortcut?: string; onSelect: () => void }[] };
  const quick = snooze.items.find((i) => i.shortcut === 'list.hide')!;
  expect(quick.id).toBe(`snooze-${QUICK_SNOOZE}`);
  quick.onSelect();
  expect(acts.snooze).toHaveBeenCalledWith(group, QUICK_SNOOZE);
});

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

test('the greeting band names the person, and says nothing needs them when the list is empty', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const now = new Date(2026, 11, 8, 10);
  act(() => root!.render(createElement(Greeting, { name: 'Ada', empty: false, now })));
  const band = host.querySelector('[data-slot=inbox-greeting]')!;
  // The day in the mono label, then the greeting as the title (spec 10.12).
  expect(band.querySelector('[data-slot=inbox-date]')?.textContent).toBe('Tue 8 Dec');
  expect(band.querySelector('[data-slot=inbox-date]')?.className).toContain('font-mono');
  expect(band.querySelector('[data-slot=inbox-date]')?.className).not.toMatch(/accent|brand|primary/);
  // As written, not shouted: no uppercase or tracking on a label (spec 2.8).
  expect(band.querySelector('[data-slot=inbox-date]')?.className).not.toMatch(/uppercase|tracking-/);
  expect(band.querySelector('.type-title')?.textContent).toMatch(/^(Up late|Good (morning|afternoon|evening)), Ada$/);
  expect(band.className).toContain('h-36');
  act(() => root!.render(createElement(Greeting, { name: 'Ada Lovelace', empty: true })));
  const empty = host.querySelector('[data-slot=inbox-greeting]')!;
  expect(empty.textContent).toContain('Nothing needs you');
  expect(empty.className).toContain('h-50');
});

test('each question has a row even when the same agent asked both', () => {
  const items = [
    item('first', 'agent:scout:question', { kind: 'question', readAt: 1 }),
    item('mention', 'channel'),
    item('second', 'agent:scout:question', { kind: 'question' }),
    item('again', 'channel'),
  ];
  const older = { ...item('old', 'agent:scout:question', { kind: 'question' }), older: true };
  expect(badgeFromList([...items, older])).toEqual({
    count: 3, waiting: true, label: '1 unread, 2 waiting on you',
  });
  expect(groupBySource(items).map((group) => entryOf(group).ids)).toEqual([
    ['first'], ['mention', 'again'], ['second'],
  ]);
});
