// KOB-148: deleting several chat messages at once. A person deletes their own, an owner or admin anyone's, and an
// agent its own (delete_message with ids), never in a run. One that cannot go is skipped, saying why.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { DECIDE_IN_A_RUN, IN_A_RUN } from './deleteForever';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const w = await owner.query(api.workspaces.get, { workspaceId: ws });
  const general = w!.channels.find((c) => !c.projectId)!._id;
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const body = (id: Id<'messages'>) => t.run(async (ctx) => (await ctx.db.get('messages', id))?.body ?? null);
  return { t, owner, priya, ws, general, body };
}

test('a person deletes several of their own messages, and anyone else\'s are skipped, saying why (KOB-148)', async () => {
  const { owner, priya, ws, general, body } = await world();
  const mine = [
    await priya.mutation(api.messages.send, { channelId: general, body: 'one' }),
    await priya.mutation(api.messages.send, { channelId: general, body: 'two' }),
  ];
  const rohits = await owner.mutation(api.messages.send, { channelId: general, body: 'not hers' });
  const gone = await priya.mutation(api.messages.send, { channelId: general, body: 'deleted already' });
  await priya.mutation(api.messages.remove, { id: gone });

  const r = await priya.mutation(api.messages.removeMany, { workspaceId: ws, ids: [...mine, rohits, gone] });
  expect(r).toEqual({ deleted: 2, skipped: [{ id: rohits, reason: 'not yours' }, { id: gone, reason: 'gone' }] });
  expect(await body(mine[0])).toBeNull();
  expect(await body(mine[1])).toBeNull();
  expect(await body(rohits)).toBe('not hers');

  await expect(priya.mutation(api.messages.removeMany, { workspaceId: ws, ids: Array(101).fill(rohits) })).rejects.toThrow(/ids: delete at most 100/);
});

test('an owner deletes anyone\'s, and a root with replies keeps its thread unless its replies go too (KOB-148)', async () => {
  const { owner, priya, ws, general, body } = await world();
  const hers = await priya.mutation(api.messages.send, { channelId: general, body: 'hers' });
  const root = await priya.mutation(api.messages.send, { channelId: general, body: 'a question' });
  await owner.mutation(api.messages.send, { channelId: general, body: 'an answer', parentId: root });
  const lone = await priya.mutation(api.messages.send, { channelId: general, body: 'another question' });
  const reply = await owner.mutation(api.messages.send, { channelId: general, body: 'its answer', parentId: lone });

  expect(await owner.mutation(api.messages.removeMany, { workspaceId: ws, ids: [hers, root, lone, reply] })).toEqual({ deleted: 4, skipped: [] });
  expect(await body(hers)).toBeNull();
  expect(await body(root)).toMatch(/deleted/);
  expect((await owner.query(api.messages.thread, { rootId: root }))!.replies).toHaveLength(1);
  // A root whose replies went with it goes for good.
  expect(await body(lone)).toBeNull();
  expect(await owner.mutation(api.messages.removeMany, { workspaceId: ws, ids: [root] })).toEqual({ deleted: 0, skipped: [{ id: root, reason: 'already deleted' }] });
});

test('an agent deletes several of its own messages with delete_message ids, never anyone else\'s, and never in a run (KOB-148)', async () => {
  const { t, owner, ws, general, body } = await world();
  const tokenHash = await sha256((await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' })).key);
  const codex = (action: string, args: object = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@mac', action, args }) as Promise<any>;
  await codex('checkin');
  const posted = [(await codex('post', { channel: '#general', text: 'dup one' })).id, (await codex('post', { channel: '#general', text: 'dup two' })).id];
  const rohits = await owner.mutation(api.messages.send, { channelId: general, body: 'a person wrote this' });

  expect(await codex('delete_message', { ids: [...posted, rohits, 'nonsense'] })).toEqual({
    deleted: 2,
    skipped: [{ id: rohits, reason: 'not yours' }, { id: 'nonsense', reason: 'gone' }],
  });
  expect(await body(posted[0])).toBeNull();
  expect(await body(rohits)).toBe('a person wrote this');
  await expect(codex('delete_message', { id: rohits, ids: [rohits] })).rejects.toThrow(/not both/);

  // In a run nothing is deleted for good.
  const agentId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'codex@mac')!.member._id;
  const runId = await owner.action(api.runs.start, { agentId, prompt: 'Tidy up' });
  const claimed = await codex('run_claim', { id: runId, device: 'mac', runner: 'r1', hold: true, levels: true });
  const kept = (await codex('post', { channel: '#general', text: 'kept' })).id;
  const inRun = await t.mutation(internal.agentApi.call, { tokenHash: await sha256(claimed.token), agent: 'codex@mac', action: 'delete_message', args: { ids: [kept] } }).catch((e: Error) => e);
  expect(String(inRun)).toMatch(new RegExp(`${IN_A_RUN}|${DECIDE_IN_A_RUN}`.replace(/[.?()]/g, '\\$&')));
  expect(await body(kept)).toBe('kept');
});
