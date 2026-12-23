// The chat feed's rules: which messages collapse under the one before, which threads are listed, how channels group by folder,
// whose name a message goes by, and how an agent's button variant maps onto the hub's buttons.
import { expect, test } from 'vitest';
import { NO_ONE_MENTIONED, at, continues, groupByFolder, lineOf, repliedAgo, rowsOf, senderOf, threadsOf, unaskedLabel, type Item } from '../src/chat/feedItems';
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

test('typing and posts through different MCP clients have separate headings', () => {
  const mcp = msg('a', 1, { mcpClient: 'Claude', mcpVia: 'Rohan' });
  expect(continues(msg('a', 0), mcp)).toBe(false);
  expect(continues(mcp, msg('a', 2))).toBe(false);
  expect(continues(mcp, msg('a', 2, { mcpClient: 'Codex', mcpVia: 'Rohan' }))).toBe(false);
  expect(continues(mcp, { ...mcp, _creationTime: T + 120_000 })).toBe(true);
});

test('a new author, a gap of five minutes or a new kind starts a new block', () => {
  expect(continues(msg('a', 0), msg('b', 1))).toBe(false);
  expect(continues(msg('a', 0), msg('a', 5))).toBe(false);
  expect(continues(msg('a', 0), msg('a', 1, { kind: 'result' }))).toBe(false);
});

test('a question starts its own block, so its "Needs a reply" sits on its own heading', () => {
  // Grouped, the marker showed above the question's text, where it read as the line before's (QH-25).
  expect(continues(msg('a', 0), msg('a', 1, { needsReply: true }))).toBe(false);
  // What follows a question by the same author still collapses under it.
  expect(continues(msg('a', 0, { needsReply: true }), msg('a', 1))).toBe(true);
});

test('a reply in the last minute was "just now", never "0 seconds ago"', () => {
  expect(repliedAgo(T, T)).toBe('just now');
  expect(repliedAgo(T, T + 59_000)).toBe('just now');
  // Written since the shared minute clock last ticked.
  expect(repliedAgo(T + 20_000, T)).toBe('just now');
  expect(repliedAgo(T, T + 3 * 60_000)).toBe('3 minutes ago');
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

test('a question that reached no one says why: it mentioned nobody, or nobody it mentioned can answer', () => {
  expect(unaskedLabel('Who owns the venue?')).toBe(NO_ONE_MENTIONED);
  expect(unaskedLabel('<@kd7bilal0000000002> who owns the venue?')).toBe('No one can answer');
});

const item = (id: string, minutes: number, extra: Record<string, unknown> = {}) =>
  ({ message: { _id: id, body: id, ...msg('a', minutes, extra) }, author: { name: 'Asha', kind: 'human' }, names: {} }) as unknown as Item;

test('each day starts with its own heading, and a message that goes on from the one before has none', () => {
  const day = 24 * 60;
  const rows = rowsOf([item('one', 0), item('two', 1), item('three', day), item('four', day + 30)]);
  expect(rows.map((r) => [r.key, r.day, r.joins])).toEqual([
    ['one', true, false],
    ['two', false, true],
    ['three', true, false],
    ['four', false, false],
  ]);
});

test('an AI goes by its own name, and an app that posts for a person says for whom', () => {
  const agent = { message: msg('ai', 0), author: { name: 'claude-code@atelier', kind: 'agent' } };
  expect(senderOf(agent, 'me')).toMatchObject({ ai: true, name: 'Claude Code', whole: 'Claude Code' });
  const app = { message: msg('me', 0, { mcpClient: 'Claude', mcpVia: 'Rohan' }), author: { name: 'Rohan', kind: 'human' } };
  expect(senderOf(app, 'me')).toMatchObject({ ai: true, name: 'Claude', whole: 'Claude for you' });
  expect(senderOf(app, 'someone else').whole).toBe('Claude for Rohan');
  expect(senderOf({ message: msg('a', 0), author: { name: 'Asha', kind: 'human' } }, 'me')).toMatchObject({ ai: false, name: 'Asha', whole: 'Asha' });
});

test('one line of a message: its first words with names in it, its files, or that it was deleted', () => {
  expect(lineOf({ ...item('x', 0, { body: '<@kd7asha00000000001> look\nat this' }), names: { kd7asha00000000001: 'codex@atelier' } } as unknown as Item)).toBe('@Codex look');
  expect(lineOf(item('x', 0, { body: '', files: [{ storageId: 'f', name: 'plan.pdf', size: 1, contentType: 'application/pdf' }] }))).toContain('plan.pdf');
  expect(lineOf(item('x', 0, { deletedAt: T }))).toBe('Deleted message');
});
