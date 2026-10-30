// Comments on a board's cards (KOB-107): who may read, write, reply, resolve and remove them, and that they
// stay on their card without changing the board.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

const card = (id: string, x: number, words: string) => ({
  id,
  x,
  y: 0,
  width: { mode: 'fixed', value: 300 },
  height: { mode: 'hug' },
  chrome: { background: true, border: true, fill: 'white' },
  components: [{ id: `k${id}`, kind: 'text', text: words }],
  children: [],
});

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const board = JSON.stringify({
    id: 'b',
    name: 'Plan',
    theme: 'paper',
    links: [],
    arrows: [],
    cards: [card('c1', 0, 'Scope'), card('c2', 400, 'Build')],
  });
  const boardId = await owner.mutation(api.boards.create, { workspaceId: ws, name: 'Plan', board });
  /** Someone let in with a room code, then given `boards` access at `level`. */
  const join = async (name: string, level: 'view' | 'comment' | 'edit') => {
    const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
    const who = await signIn(t, name);
    await who.mutation(api.rooms.enter, { code: display });
    const members = await owner.query(api.members.list, { workspaceId: ws });
    const memberId = members.find((m) => m.member.name === name)!.member._id;
    await owner.mutation(api.members.setAccess, {
      memberId,
      perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: level, agents: 'view' },
    });
    return who;
  };
  return { t, owner, ws, boardId, join };
}

test('a comment on a card is read, replied to and resolved by others, and leaves the card as it was', async () => {
  const { owner, boardId, join } = await world();
  const bea = await join('Bea', 'comment');
  const cal = await join('Cal', 'view');
  const before = (await owner.query(api.boards.load, { boardId }))!.board;

  const threadId = await owner.mutation(api.boardComments.add, {
    boardId,
    cardId: 'c1',
    body: '  Is the scope too wide?  ',
  });
  const read = async (who: typeof owner) => (await who.query(api.boardComments.list, { boardId }))!;
  // Bea, who may comment, and Cal, who may only look, both read it, on its card.
  for (const who of [bea, cal]) {
    const { threads } = await read(who);
    expect(threads.map((x) => [x.cardId, x.resolved, x.comments.map((c) => [c.author, c.body])])).toEqual([
      ['c1', false, [['Rohit', 'Is the scope too wide?']]],
    ]);
  }
  expect((await read(bea)).canComment).toBe(true);
  expect((await read(cal)).canComment).toBe(false);

  // Bea replies and resolves it.
  await bea.mutation(api.boardComments.reply, { threadId, body: 'Cut the importer' });
  await bea.mutation(api.boardComments.resolve, { threadId, resolved: true });
  const thread = (await read(owner)).threads[0];
  expect(thread).toMatchObject({ resolved: true, resolvedBy: 'Bea' });
  expect(thread.comments.map((c) => c.body)).toEqual(['Is the scope too wide?', 'Cut the importer']);

  // A reply opens a resolved thread again; resolving and reopening are Bea's to do too.
  await owner.mutation(api.boardComments.reply, { threadId, body: 'And the export?' });
  expect((await read(owner)).threads[0]).toMatchObject({ resolved: false, resolvedBy: null });
  await bea.mutation(api.boardComments.resolve, { threadId, resolved: true });
  await bea.mutation(api.boardComments.resolve, { threadId, resolved: false });
  expect((await read(owner)).threads[0].resolved).toBe(false);

  // Cal may only look.
  await expect(cal.mutation(api.boardComments.add, { boardId, cardId: 'c2', body: 'Hi' })).rejects.toThrow(
    /cannot comment/,
  );
  await expect(cal.mutation(api.boardComments.reply, { threadId, body: 'Hi' })).rejects.toThrow(/cannot comment/);
  await expect(cal.mutation(api.boardComments.resolve, { threadId, resolved: true })).rejects.toThrow(/cannot comment/);

  // The board itself is as it was: commenting writes no change to it.
  expect((await owner.query(api.boards.load, { boardId }))!.board).toBe(before);
  expect(await owner.query(api.boards.ops, { boardId, after: 0 })).toEqual([]);

  // The card moves; the thread is still on it.
  await owner.mutation(api.boards.appendOps, {
    boardId,
    ops: [
      {
        hid: 'h1',
        label: 'Move card',
        op: JSON.stringify({ type: 'moveCard', cardId: 'c1', x: 900, y: 600 }),
        inv: JSON.stringify({ type: 'moveCard', cardId: 'c1', x: 0, y: 0 }),
      },
    ],
  });
  expect((await read(cal)).threads.map((x) => x.cardId)).toEqual(['c1']);
});

test('a comment is removed by whoever wrote it, an editor or an admin, and the first one takes its thread', async () => {
  const { owner, boardId, join } = await world();
  const bea = await join('Bea', 'comment');
  const eve = await join('Eve', 'edit');
  const threadId = await owner.mutation(api.boardComments.add, { boardId, cardId: 'c1', body: 'Start' });
  const beas = await bea.mutation(api.boardComments.reply, { threadId, body: 'Bea here' });
  const second = await bea.mutation(api.boardComments.add, { boardId, cardId: 'c2', body: 'Another' });
  await bea.mutation(api.boardComments.reply, { threadId: second, body: 'And a reply' });

  // Bea cannot remove Rohit's comment, but can remove her own.
  await expect(bea.mutation(api.boardComments.remove, { commentId: threadId })).rejects.toThrow(/only remove your own/);
  await bea.mutation(api.boardComments.remove, { commentId: beas });
  // Eve edits the board, so she can remove Bea's thread, replies and all.
  await eve.mutation(api.boardComments.remove, { commentId: second });
  const { threads } = (await owner.query(api.boardComments.list, { boardId }))!;
  expect(threads.map((x) => [x.cardId, x.comments.map((c) => c.body)])).toEqual([['c1', ['Start']]]);
  // A reply's id is not a thread.
  const reply = await owner.mutation(api.boardComments.reply, { threadId, body: 'Reply' });
  await expect(owner.mutation(api.boardComments.reply, { threadId: reply, body: 'x' })).rejects.toThrow(
    /No such comment thread/,
  );
  await expect(owner.mutation(api.boardComments.add, { boardId, cardId: 'c1', body: '   ' })).rejects.toThrow(
    /10,000 characters or less/,
  );
  await expect(owner.mutation(api.boardComments.add, { boardId, cardId: 'c 1', body: 'x' })).rejects.toThrow(
    /id of a card/,
  );
});

test('someone who cannot see the board reads nothing and cannot comment', async () => {
  const { t, owner, boardId } = await world();
  const stranger = await signIn(t, 'Stranger');
  const other = await stranger.mutation(api.workspaces.create, { name: 'Other' });
  expect(other).toBeTruthy();
  const threadId = await owner.mutation(api.boardComments.add, { boardId, cardId: 'c1', body: 'Private' });
  expect(await stranger.query(api.boardComments.list, { boardId })).toBeNull();
  await expect(stranger.mutation(api.boardComments.add, { boardId, cardId: 'c1', body: 'x' })).rejects.toThrow();
  await expect(stranger.mutation(api.boardComments.reply, { threadId, body: 'x' })).rejects.toThrow();
  // An archived board's comments are not shown either.
  await owner.mutation(api.boards.update, { boardId, archived: true });
  expect(await owner.query(api.boardComments.list, { boardId })).toBeNull();
});

test('an agent comments on a card, replies, resolves, reads and deletes, as a person may', async () => {
  const { t, owner, ws, boardId } = await world();
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude@rog', action, args }) as Promise<any>;
  const read = async (args: Record<string, unknown>) =>
    (
      (await t.query(internal.agentApi.read, { tokenHash, agent: 'claude@rog', action: 'board_comments', args })) as {
        result: any;
      }
    ).result;
  await call('checkin');

  const made = await call('board_comment', { id: boardId, card: 'c2', text: 'Who builds this?' });
  expect(made.thread).toBe(made.id);
  await expect(call('board_comment', { id: boardId, card: 'gone', text: 'x' })).rejects.toThrow(
    /gone.{0,3} on that board/,
  );
  await expect(call('board_comment', { id: boardId, card: 'c2', resolved: true })).rejects.toThrow(/needs the thread/);
  await expect(call('board_comment', { thread: made.thread })).rejects.toThrow(/Give text to reply/);
  const reply = await owner.mutation(api.boardComments.reply, {
    threadId: made.thread as Id<'boardComments'>,
    body: 'Eve does',
  });
  expect(await call('board_comment', { thread: made.thread, text: 'Thanks', resolved: true })).toMatchObject({
    thread: made.thread,
    resolved: true,
  });

  const all = await read({ id: boardId });
  expect(all.threads).toHaveLength(1);
  expect(all.threads[0]).toMatchObject({ id: made.thread, card: 'c2', resolved: true, resolvedBy: 'claude@rog' });
  expect(all.threads[0].comments.map((c: any) => [c.author, c.text])).toEqual([
    ['claude@rog', 'Who builds this?'],
    ['Rohit', 'Eve does'],
    ['claude@rog', 'Thanks'],
  ]);
  expect((await read({ id: boardId, card: 'c1' })).threads).toEqual([]);

  expect(await call('board_comment_delete', { comment: reply })).toEqual({ ok: true });
  expect(await call('board_comment_delete', { comment: made.thread })).toEqual({ ok: true });
  expect((await read({ id: boardId })).threads).toEqual([]);
});
