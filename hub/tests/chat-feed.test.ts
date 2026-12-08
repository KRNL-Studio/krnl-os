// The chat feed's rules (docs/design/kernel-ui-spec.md 7, Chat): which messages collapse under the one before, what
// the header's Threads menu lists, how a project's channel menu groups by folder, and how an agent's button variant
// maps onto the hub's buttons.
import { expect, test } from 'vitest';
import { at, continues, groupByFolder, threadsOf } from '../src/chat/feed';
import { buttonVariant } from '../src/components/intelligent-ui/blocks/buttonVariant';

const T = Date.UTC(2026, 11, 4, 9, 0);
const msg = (authorId: string, minutes: number, extra: Record<string, unknown> = {}) => ({
  authorId,
  kind: 'note',
  _creationTime: T + minutes * 60_000,
  ...extra,
});

test('one author within five minutes collapses under the message before', () => {
  expect(continues(msg('a', 0), msg('a', 4))).toBe(true);
  expect(continues(undefined, msg('a', 0))).toBe(false);
});

test('a new author, a gap of five minutes or a new kind starts a new block', () => {
  expect(continues(msg('a', 0), msg('b', 1))).toBe(false);
  expect(continues(msg('a', 0), msg('a', 5))).toBe(false);
  expect(continues(msg('a', 0), msg('a', 1, { kind: 'result' }))).toBe(false);
});

test('imported history is grouped by when it was said, not when it was stored', () => {
  const said = msg('a', 600, { createdAt: T });
  expect(at(said)).toBe(T);
  expect(continues(msg('a', 0), { ...msg('a', 900), createdAt: T + 60_000 })).toBe(true);
});

test('the Threads menu lists messages with replies, the most recently answered first', () => {
  const items = [
    { message: msg('a', 0, { replyCount: 2, lastReplyAt: T + 10 * 60_000 }) },
    { message: msg('b', 1) },
    { message: msg('c', 2, { replyCount: 1, lastReplyAt: T + 30 * 60_000 }) },
    { message: msg('d', 3, { replyCount: 0 }) },
  ];
  expect(threadsOf(items).map((i) => i.message.authorId)).toEqual(['c', 'a']);
});

test('a project channel menu shows channels in no folder first, then each folder by path', () => {
  const paths: Record<string, string> = { f1: 'Research', f2: 'Design / Mocks' };
  const groups = groupByFolder(
    [
      { name: 'research', folderId: 'f1' },
      { name: 'general' },
      { name: 'mocks', folderId: 'f2' },
      { name: 'gone', folderId: 'deleted' },
    ],
    (id) => paths[id],
  );
  expect(groups.map((g) => [g.folder, g.rows.map((r) => r.name)])).toEqual([
    ['', ['general', 'gone']],
    ['Design / Mocks', ['mocks']],
    ['Research', ['research']],
  ]);
});

test("an agent's button variants map onto the spec's buttons, never the old names", () => {
  expect(buttonVariant(undefined)).toBe('primary');
  expect(buttonVariant('default')).toBe('primary');
  expect(buttonVariant('outline')).toBe('secondary');
  expect(buttonVariant('secondary')).toBe('secondary');
  expect(buttonVariant('ghost')).toBe('ghost');
  expect(buttonVariant('destructive')).toBe('danger');
});
