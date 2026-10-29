// KOB-13: the names sessions made up are merged into their device agents. Their posts keep the old name, their open
// issues move, they are no longer members, and a call under an old name speaks as the device agent.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Merge' });
  const { id: keyId, key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'ROG' });
  const as =
    (agent: string) =>
    async (action: string, args: Record<string, unknown> = {}) => {
      const r = await t.fetch('/api/agent', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent, action, args }),
      });
      const out = (await r.json()) as { result?: any; error?: { message: string } };
      if (out.error) throw new Error(out.error.message);
      return out.result;
    };
  const device = as('claude-code@rog');
  const lead = as('claude-code@rog (styles lead)');
  await device('checkin');
  // Before KOB-13 a key let a session make up a name; that is how these came about. No key can now, so it is put in as it was.
  await t.run(async (ctx: any) => {
    const k = await ctx.db.get('apiKeys', keyId);
    const id = await ctx.db.insert('members', {
      workspaceId: ws,
      kind: 'agent',
      name: 'claude-code@rog (styles lead)',
      role: 'member',
      agent: { runtime: 'local', createdBy: k.createdBy, keyId },
    });
    await ctx.db.insert('grants', { workspaceId: ws, memberId: id, perms: k.perms });
  });
  await lead('post', { channel: 'general', project: 'Merge', text: 'Styles are in.' });
  const [open] = await lead('issue_add', { project: 'Merge', title: 'Tidy the styles' });
  const [closed] = await lead('issue_add', { project: 'Merge', title: 'Ship the styles' });
  await lead('issue_update', { id: open.key, claim: true });
  await lead('issue_update', { id: closed.key, claim: true });
  await lead('issue_update', { id: closed.key, status: 'done' });
  const merge = (dryRun: boolean, from = ['claude-code@rog (styles lead)', 'sol · nobody']) =>
    t.mutation(internal.members.mergeAgents, { workspaceId: ws, into: 'claude-code@rog', from, dryRun });
  const agents = async () =>
    (await owner.query(api.members.list, { workspaceId: ws }))
      .filter((m) => m.member.kind === 'agent')
      .map((m) => m.member.name);
  return { t, owner, ws, as, device, lead, open, closed, merge, agents };
}

test('a dry run counts and changes nothing', async () => {
  const w = await world();
  expect(await w.merge(true)).toEqual([
    { name: 'claude-code@rog (styles lead)', merged: false, issues: 1, named: 0 },
    { name: 'sol · nobody', merged: false, issues: 0, named: 0, note: 'not found' },
  ]);
  expect((await w.agents()).sort()).toEqual(['claude-code@rog', 'claude-code@rog (styles lead)']);
});

test('a merged name keeps its posts, hands its open issues on, and speaks as the device agent', async () => {
  const w = await world();
  expect((await w.merge(false))[0]).toEqual({
    name: 'claude-code@rog (styles lead)',
    merged: true,
    issues: 1,
    named: 0,
  });
  // No longer a member.
  expect(await w.agents()).toEqual(['claude-code@rog']);
  // Its post keeps the name it was written under.
  const said = await w.device('messages', { project: 'Merge' });
  expect(said.map((m: any) => [m.by, m.text])).toContainEqual(['claude-code@rog (styles lead)', 'Styles are in.']);
  // The open issue moved, with its claim cleared; the finished one stays as it was.
  expect(await w.device('issue', { id: w.open.key })).toMatchObject({
    assignee: 'claude-code@rog',
    status: 'in_progress',
  });
  expect((await w.device('issue', { id: w.open.key })).claim).toBeUndefined();
  expect(await w.device('issue', { id: w.closed.key })).toMatchObject({
    assignee: 'claude-code@rog (styles lead)',
    status: 'done',
  });
  // A session still using the old name speaks as the device agent.
  expect((await w.lead('checkin')).you).toBe('claude-code@rog');
  // Running it again changes nothing.
  expect((await w.merge(false))[0]).toMatchObject({ merged: false, note: 'already merged' });
});

test('a name is merged only into an agent on its own key', async () => {
  const w = await world();
  const { key } = await w.owner.mutation(api.keys.create, { workspaceId: w.ws, label: 'MacBook' });
  await w.t.fetch('/api/agent', {
    method: 'POST',
    headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'claude-code@mac', action: 'checkin', args: {} }),
  });
  await expect(
    w.t.mutation(internal.members.mergeAgents, {
      workspaceId: w.ws,
      into: 'claude-code@mac',
      from: ['claude-code@rog (styles lead)'],
      dryRun: false,
    }),
  ).rejects.toThrow(/are not on the same key/);
});
