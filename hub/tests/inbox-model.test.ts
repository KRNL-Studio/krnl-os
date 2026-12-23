import { expect, test, vi } from 'vitest';

vi.mock('../src/backend/react', () => ({ useMutation: () => vi.fn(), useQuery: () => undefined }));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));

const { groupBySource, isWaiting } = await import('../src/inbox/actions');
const { entryOf, placeToOpen, rowMenu, rowsOf, QUICK_SNOOZE } = await import('../src/inbox/model');
const { badgeFromList } = await import('../src/shell/inboxBadge');
const { reviewsOf } = await import('../src/inbox/reviews');
type Item = import('../src/inbox/actions').Item;
type Actions = import('../src/inbox/model').Actions;

const item = (id: string, source: string, extra: Record<string, unknown> = {}) =>
  ({ n: { _id: id, kind: 'mention', title: id, ...extra }, source: { key: source, name: source } }) as unknown as Item;

const fakeActs = (): Actions & Record<string, ReturnType<typeof vi.fn>> =>
  ({ open: vi.fn(), read: vi.fn(), done: vi.fn(), snooze: vi.fn(), wake: vi.fn() }) as never;

const ids = (menu: ReturnType<typeof rowMenu>) => menu.map((m) => ('id' in m ? m.id : '|'));

test('only a question waits on the viewer', () => {
  expect(isWaiting(item('a', 's', { kind: 'question' }))).toBe(true);
  expect(isWaiting(item('b', 's'))).toBe(false);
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

const leads = (kind: string, n: Record<string, unknown> = {}, more: Record<string, unknown> = {}) =>
  placeToOpen({ ...item('a', 's', { kind, ...n }), ...more } as Item, '/w/w1');

test('what a notice is about is what its button says and what it opens', () => {
  const inProject = { projectId: 'p1' };
  expect(leads('comment', { issueId: 'i1', channelId: 'c1' }, inProject)).toEqual({ label: 'Open the issue', path: '/w/w1/p/p1/issues/i1' });
  expect(leads('comment', { boardId: 'b1', cardId: 'k 1' }, inProject)).toEqual({ label: 'Open the canvas', path: '/w/w1/p/p1/boards/b1?card=k%201' });
  expect(leads('mention', { docId: 'd1', blockId: 'x' })).toEqual({ label: 'Open the document', path: '/w/w1/docs/d1?block=x' });
  expect(leads('mention', { channelId: 'c1' }, { ...inProject, threadId: 'm1' })).toEqual({ label: 'Open the chat', path: '/w/w1/p/p1/chat/c1?m=m1' });
  expect(leads('mention', { channelId: 'c1' })).toEqual({ label: 'Open the chat', path: '/w/w1/chat/c1' });
  expect(leads('run', { runId: 'r1' })).toEqual({ label: 'Open the run', path: '/w/w1/agents?run=r1' });
  expect(leads('run')).toEqual({ label: 'Open Your AIs', path: '/w/w1/agents' });
  expect(leads('assigned', { issueIds: ['i1', 'i2'] }, inProject)).toEqual({ label: 'Open my issues', path: '/w/w1/my-issues' });
  expect(leads('stale', { issueIds: ['i1'] }, inProject)).toEqual({ label: 'Open the issues', path: '/w/w1/p/p1/issues?stale=1' });
  expect(leads('run', { issueIds: ['i1', 'i2'] }, inProject)).toEqual({ label: 'Open the issues', path: '/w/w1/p/p1/issues' });
  expect(leads('workspace')).toEqual({ label: 'Open settings', path: '/w/w1/settings/data' });
  expect(leads('rules')).toEqual({ label: 'Open the rules', path: '/w/w1/settings/rules' });
});

test('a notice with nowhere to go says why, and its menu row is greyed out with the same reason', () => {
  const gone = 'It is gone, or it is no longer shared with you.';
  expect(leads('comment', { issueId: 'i1' })).toEqual({ label: 'Open the issue', why: gone });
  expect(leads('stale', { issueIds: ['i1'] })).toEqual({ label: 'Open the issues', why: gone });
  expect(leads('run', { issueIds: ['i1'] })).toEqual({ label: 'Open the issues', why: gone });
  // The app's own errors, and any kind that a newer server sends.
  for (const kind of ['errors', 'question', 'something-new'])
    expect(leads(kind)).toEqual({ label: 'Open', why: 'All of it is here. There is no page to open.' });
  const why = (kind: string, n = {}) => (rowMenu([item('a', 's', { kind, ...n })], 'open', fakeActs())[0] as { why?: string }).why;
  expect(why('errors')).toBe('All of it is here. There is no page to open.');
  expect(why('mention', { channelId: 'c1' })).toBeUndefined();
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

test('finished work waits for its reviewer, once, and stands apart from the updates around it', () => {
  const ready = (id: string) => item(id, 'issue', { kind: 'comment', title: 'HAR-1 ready for review', issueId: 'i1' });
  const issue = (job: object, canEdit = true) => ({ canEdit, issue: { _id: 'i1', projectId: 'p1', title: 'Pictures', workQueue: { state: 'in_review', reviewerId: 'me', claimedBy: 'codex', revision: 4, ...job } } });
  const found = (job: object, canEdit?: boolean) => [...reviewsOf([ready('n1'), ready('n2')], [issue(job, canEdit) as never], 'me' as never).keys()];
  expect(found({})).toEqual(['n1']);
  // Settled, someone else's to look at, my own work, or not mine to change.
  expect(found({ state: 'accepted' })).toEqual([]);
  expect(found({ reviewerId: 'other' })).toEqual([]);
  expect(found({ claimedBy: 'me' })).toEqual([]);
  expect(found({}, false)).toEqual([]);
  const waits = (i: Item) => i.n._id === 'n1';
  expect(groupBySource([ready('n0'), ready('n1'), ready('n2')], waits).map((g) => g.map((i) => i.n._id))).toEqual([['n0', 'n2'], ['n1']]);
});
