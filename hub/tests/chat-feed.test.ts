// The chat feed's rules (docs/design/kernel-ui-spec.md 7, Chat): which messages collapse under the one before, what
// the header's Threads menu lists, how a project's channel menu groups by folder, and how an agent's button variant
// maps onto the hub's buttons.
import { expect, test } from 'vitest';
import { NO_ONE_MENTIONED, at, barInside, continues, groupByFolder, repliedAgo, threadsOf, unaskedLabel } from '../src/chat/feed';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

test("a message's hover bar drops inside it where half of it would be cut off at the feed's top", () => {
  // The bar is 32 px and sits half above the message, so it needs 16 px, and 4 more to clear the edge.
  expect(barInside(56)).toBeNull();
  expect(barInside(20)).toBeNull();
  expect(barInside(12)).toBe(-8);
  expect(barInside(0)).toBe(4);
  // A message scrolled partly out of view: the bar stays 4 px below the feed's edge.
  expect(barInside(-100)).toBe(104);
});

test('the chat header draws its hairline once the feed has scrolled (spec 3.3)', () => {
  const css = readFileSync(resolve(import.meta.dirname, '../src/chat/chat.css'), 'utf8');
  expect(css).toMatch(/\[data-chat\]\[data-feed-scrolled\] > \[data-slot='page-header'\] \{\s*border-bottom-color: var\(--border\);/);
  const view = readFileSync(resolve(import.meta.dirname, '../src/chat/ChatView.tsx'), 'utf8');
  expect(view).toContain('data-feed-scrolled={feedScrolled || undefined}');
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
