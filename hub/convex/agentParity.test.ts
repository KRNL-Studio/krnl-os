// The tools KOB-9 adds so an agent can do what a person does in the app, on the real engine.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

async function workspace(t: ReturnType<typeof setup>, person: string, name: string) {
  const owner = await signIn(t, person);
  const workspaceId = await owner.mutation(api.workspaces.create, { name });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: `${person}'s device` });
  const tokenHash = await sha256(key);
  const call = (agent: string, action: string, args: object = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  const memberId = async (who: string) =>
    (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === who)!.member._id;
  return { owner, workspaceId, call, memberId };
}

test('an agent edits its own message, tells who it newly mentions, and edits nobody else’s', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const mine = await call('codex@test', 'post', { text: 'Draft is up' });
  const theirs = await call('claude@test', 'post', { text: 'Not yours' });
  const general = (await owner.query(api.workspaces.get, { workspaceId }))!.channels.find((c) => !c.projectId)!._id;
  const byPerson = await owner.mutation(api.messages.send, { channelId: general, body: 'A person said this' });

  expect(await call('codex@test', 'message_edit', { id: mine.id, text: 'Draft is ready for @Rohit' })).toEqual({
    ok: true,
  });
  const rohit = await memberId('Rohit');
  const told = await t.run(async (ctx: any) =>
    (await ctx.db.query('notifications').collect()).filter((n: any) => n.recipientId === rohit && n.kind === 'mention'),
  );
  expect(told).toHaveLength(1);

  await expect(call('codex@test', 'message_edit', { id: theirs.id, text: 'Changed' })).rejects.toThrow(
    /only edit your own/,
  );
  await expect(call('codex@test', 'message_edit', { id: byPerson, text: 'Changed' })).rejects.toThrow(
    /only edit your own/,
  );
  await expect(call('codex@test', 'message_edit', { id: mine.id, text: '   ' })).rejects.toThrow(/cannot be empty/);
  await expect(call('codex@test', 'message_edit', { id: 'not-an-id', text: 'Changed' })).rejects.toThrow(
    /No such message/,
  );

  const elsewhere = await workspace(t, 'Priya', 'Private');
  const hidden = await elsewhere.call('codex@priya', 'post', { text: 'Private note' });
  await expect(call('codex@test', 'message_edit', { id: hidden.id, text: 'Changed' })).rejects.toThrow(
    /No such message/,
  );

  const feed = await owner.query(api.messages.list, {
    channelId: general,
    paginationOpts: { numItems: 20, cursor: null },
  });
  const bodies = feed.page.map((m) => m.message.body);
  expect(bodies).toContain(`Draft is ready for <@${rohit}>`);
  expect(bodies).toEqual(expect.arrayContaining(['Not yours', 'A person said this']));
  expect(feed.page.find((m) => m.message._id === mine.id)!.message.editedAt).toBeGreaterThan(0);
});

test('an agent cancels a run it may manage once, and no run it may not', async () => {
  const t = setup();
  const { owner, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  await call('codex@test', 'checkin');
  await call('claude@test', 'checkin');
  const runner = await memberId('claude@test');
  const status = async (id: string) => (await t.run(async (ctx: any) => ctx.db.get('runs', id))).status;

  const first = await owner.action(api.runs.start, { agentId: runner, prompt: 'Draft the plan' });
  expect(await call('codex@test', 'run_cancel', { id: first })).toEqual({ cancelled: true });
  expect(await status(first)).toBe('cancelled');
  expect(await call('codex@test', 'run_cancel', { id: first })).toEqual({ cancelled: false });

  // Viewing runs is not enough to stop one.
  const second = await owner.action(api.runs.start, { agentId: runner, prompt: 'Review the plan' });
  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' },
  });
  await expect(call('codex@test', 'run_cancel', { id: second })).rejects.toThrow(/edit access to agents/);
  expect(await status(second)).toBe('queued');

  const elsewhere = await workspace(t, 'Priya', 'Private');
  await elsewhere.call('codex@priya', 'checkin');
  const hidden = await elsewhere.owner.action(api.runs.start, {
    agentId: await elsewhere.memberId('codex@priya'),
    prompt: 'Private',
  });
  await expect(call('claude@test', 'run_cancel', { id: hidden })).rejects.toThrow(/No such run/);
  await expect(call('claude@test', 'run_cancel', { id: 'not-an-id' })).rejects.toThrow(/No such run/);
  expect(await status(hidden)).toBe('queued');
});
