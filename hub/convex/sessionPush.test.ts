// KOB-15: what is pushed into a running session. Only items routed to that session, and by default only from the
// device's owner and the owner's own agents; the owner turns push on for anyone else.
import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';

const A = '7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40';
const B = 'c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Push' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const general = (await owner.query(api.workspaces.get, { workspaceId: ws }))!.channels.find(
    (c) => c.projectId === projectId && c.name === 'general',
  )!._id;
  const { id: keyId, key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'ROG' });
  const session =
    (id: string) =>
    async (action: string, args: Record<string, unknown> = {}) => {
      const r = await t.fetch('/api/agent', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'claude-code@rog', action, args, session: { cli: 'claude', id } }),
      });
      const out = (await r.json()) as { result?: any; error?: { message: string } };
      if (out.error) throw new Error(out.error.message);
      return out.result;
    };
  const a = session(A);
  const b = session(B);
  await a('checkin');
  await b('checkin');
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const agentId = id('claude-code@rog');
  const pushed = async (cli: string, since = 0) =>
    (await t.query(api.agentLive.sessionPush, { token: key, agent: 'claude-code@rog', session: cli, since })).map(
      (x) => x.preview,
    );
  return { t, owner, priya, ws, general, key, keyId, agentId, priyaId: id('Priya'), a, b, pushed };
}

test("the owner's message for a session is pushed into that session, and only that one", async () => {
  const w = await world();
  await w.owner.mutation(api.messages.send, {
    channelId: w.general,
    body: `<@${w.agentId}>#7f3a rebase onto main, please`,
  });
  expect(await w.pushed(A)).toEqual(['@claude-code@rog#7f3a rebase onto main, please']);
  expect(await w.pushed(B)).toEqual([]);
  // A mention of the agent as a whole is shared: it waits for check-in, and pushes nowhere.
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}> anyone free?` });
  expect(await w.pushed(A)).toHaveLength(1);
  expect(await w.pushed(B)).toEqual([]);
});

test("someone else's message waits in the inbox until the owner lets them push", async () => {
  const w = await world();
  const priyaSays = (body: string) => w.priya.mutation(api.messages.send, { channelId: w.general, body });
  await priyaSays(`<@${w.agentId}>#7f3a can you look at my branch?`);
  expect(await w.pushed(A)).toEqual([]);
  // It is still in the session's inbox.
  expect((await w.a('checkin')).waiting.map((x: any) => x.for)).toEqual(['this session']);

  const devices = await w.owner.query(api.runLimits.devices, { workspaceId: w.ws });
  const settings = devices.find((d) => d.keyId === w.keyId)!.settings!;
  await w.owner.mutation(api.runLimits.update, { keyId: w.keyId, settings: { ...settings, push: [w.priyaId] } });
  expect(await w.pushed(A)).toEqual(['@claude-code@rog#7f3a can you look at my branch?']);
  // Only the owner sets it.
  await expect(
    w.priya.mutation(api.runLimits.update, { keyId: w.keyId, settings: { ...settings, push: [w.priyaId] } }),
  ).rejects.toThrow(/Only the person who owns this device/);
});

test("the owner's own agents push too: a session naming a sibling session reaches it", async () => {
  const w = await world();
  await w.b('post', { channel: 'general', project: 'Push', text: '@claude-code@rog#7f3a the migration is merged' });
  expect(await w.pushed(A)).toEqual(['@claude-code@rog#7f3a the migration is merged']);
});

test('only what is new and not done is pushed, and only with the device key', async () => {
  const w = await world();
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}>#7f3a first` });
  const [first] = await w.t.query(api.agentLive.sessionPush, {
    token: w.key,
    agent: 'claude-code@rog',
    session: A,
    since: 0,
  });
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}>#7f3a second` });
  expect(await w.pushed(A, first.at)).toEqual(['@claude-code@rog#7f3a second']);
  await w.a('done', { id: first.id });
  expect(await w.pushed(A)).toEqual(['@claude-code@rog#7f3a second']);
  await expect(
    w.t.query(api.agentLive.sessionPush, { token: 'atlas_wrong', agent: 'claude-code@rog', session: A, since: 0 }),
  ).rejects.toThrow(/not valid/);
});

test('a Codex session hears at its next turn only what is meant for it, from people allowed to reach it', async () => {
  const w = await world();
  const codex = async (action: string, id: string) => {
    const r = await w.t.fetch('/api/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${w.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'claude-code@rog', action, args: {}, session: { cli: 'codex', id } }),
    });
    return ((await r.json()) as { result: any }).result;
  };
  const C = '019a1801-50a0-7df2-89f5-c10200fb2e06';
  await codex('heartbeat', C);
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}>#019a review the hooks PR` });
  await w.priya.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}>#019a and mine` });
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}>#7f3a not yours` });
  // A different session can fill the whole general inbox scan budget.
  await w.t.run(async (ctx) => {
    const sibling = (await ctx.db.query('liveSessions').take(10)).find((s) => s.cliSessionId === B)!;
    for (let i = 0; i < 201; i++)
      await ctx.db.insert('notifications', {
        workspaceId: w.ws, recipientId: w.agentId, sessionId: sibling._id, kind: 'mention', title: 'Another session',
      });
  });
  const { waiting } = await codex('session_waiting', C);
  expect(waiting.map((x: { preview: string }) => x.preview)).toEqual(['@claude-code@rog#019a review the hooks PR']);
  // Session 7f3a hears its own, and a call with no session hears nothing.
  expect((await w.a('session_waiting')).waiting.map((x: { preview: string }) => x.preview)).toEqual(['@claude-code@rog#7f3a not yours']);
  const bare = await w.t.fetch('/api/agent', {
    method: 'POST',
    headers: { authorization: `Bearer ${w.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'claude-code@rog', action: 'session_waiting', args: {} }),
  });
  expect(((await bare.json()) as { result: any }).result.waiting).toEqual([]);
});

test('what the agent can no longer see is neither pushed nor added to a Codex turn', async () => {
  const w = await world();
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.agentId}>#7f3a in a channel about to close` });
  expect(await w.pushed(A)).toHaveLength(1);
  expect((await w.a('session_waiting')).waiting).toHaveLength(1);
  await w.t.run((ctx) => ctx.db.patch('channels', w.general, { archivedAt: Date.now() }));
  expect(await w.pushed(A)).toEqual([]);
  expect((await w.a('session_waiting')).waiting).toEqual([]);
});
