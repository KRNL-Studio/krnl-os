import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';

test('a channel with more than 500 messages is deleted in batches, and the first call does not fail', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const channelId = await owner.mutation(api.channels.create, { workspaceId, name: 'Busy' });
  const me = (await owner.query(api.workspaces.get, { workspaceId }))!.me._id;
  await t.run(async (ctx) => {
    for (let i = 0; i < 1200; i++) {
      await ctx.db.insert('messages', { workspaceId, channelId, authorId: me, body: `Message ${i}`, kind: 'note', mentions: [] });
    }
  });

  const { name } = (await t.run((ctx) => ctx.db.get('channels', channelId)))!;
  await expect(owner.mutation(api.channels.remove, { channelId, confirm: `#${name}` })).resolves.toBeNull();

  // The rest is scheduled after each batch; the channel goes once it is empty.
  await expect
    .poll(() => t.run((ctx) => ctx.db.get('channels', channelId)), { timeout: 60_000 })
    .toBeNull();
  const left = await t.run((ctx) => ctx.db.query('messages').withIndex('by_channelId', (q) => q.eq('channelId', channelId)).take(1));
  expect(left).toEqual([]);
}, 120_000);
