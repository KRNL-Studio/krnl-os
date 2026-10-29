// KOB-147: changing several people, keys, connections and runs at once. Each is checked as one change is; one that
// is refused is skipped, saying why, and the rest still go.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { MANY_MAX } from './lib/many';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const join = async (name: string) => {
    const who = await signIn(t, name);
    await who.mutation(api.rooms.enter, { code: display });
    return who;
  };
  const [priya, jev, sam] = [await join('Priya'), await join('Jev'), await join('Sam')];
  const members = async () => await owner.query(api.members.list, { workspaceId: ws });
  const id = async (name: string) => (await members()).find((m) => m.member.name === name)!.member._id;
  return { t, owner, priya, jev, sam, ws, members, id };
}

test('roles: an owner changes several at once, and those that cannot change are skipped, saying why (KOB-147)', async () => {
  const { t, owner, priya, ws, id } = await world();
  const tokenHash = await sha256((await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' })).key);
  await t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@mac', action: 'checkin', args: {} });
  const [me, p, j, s, codex] = await Promise.all(['Rohit', 'Priya', 'Jev', 'Sam', 'codex@mac'].map(id));
  await owner.mutation(api.members.setRole, { memberId: s, role: 'admin' });

  const r = await owner.mutation(api.members.setRoleMany, { workspaceId: ws, memberIds: [p, j, s, codex, me, p], role: 'admin' });
  expect(r.done).toBe(2);
  expect(r.skipped).toEqual([
    { id: s, reason: 'already admin' },
    { id: codex, reason: 'Agents get access per room, not an admin role' },
    { id: me, reason: 'that’s you' },
  ]);
  const roles = new Map((await owner.query(api.members.list, { workspaceId: ws })).map((m) => [m.member._id, m.member.role]));
  expect([roles.get(p), roles.get(j)]).toEqual(['admin', 'admin']);
  expect(roles.get(codex)).not.toBe('admin');

  // An admin cannot make owners, and a member changes nobody.
  const asAdmin = await priya.mutation(api.members.setRoleMany, { workspaceId: ws, memberIds: [j], role: 'owner' });
  expect(asAdmin).toEqual({ done: 0, skipped: [{ id: j, reason: 'Only an owner can make or unmake owners' }] });
  await owner.mutation(api.members.setRole, { memberId: p, role: 'member' });
  await expect(priya.mutation(api.members.setRoleMany, { workspaceId: ws, memberIds: [j], role: 'guest' })).rejects.toThrow(/Only an owner or admin/);
  await expect(owner.mutation(api.members.setRoleMany, { workspaceId: ws, memberIds: Array(MANY_MAX + 1).fill(j), role: 'guest' })).rejects.toThrow(/ids: change at most 100 members/);
});

test('remove: an owner removes several at once; yourself, an owner for an admin, and someone gone are skipped (KOB-147)', async () => {
  const { owner, priya, ws, id, members } = await world();
  const [me, p, j, s] = await Promise.all(['Rohit', 'Priya', 'Jev', 'Sam'].map(id));
  await owner.mutation(api.members.setRole, { memberId: p, role: 'admin' });

  // An admin may not remove an owner; the others go.
  await owner.mutation(api.members.setRole, { memberId: j, role: 'owner' });
  const byAdmin = await priya.mutation(api.members.removeMany, { workspaceId: ws, memberIds: [j, s, p] });
  expect(byAdmin).toEqual({ done: 1, skipped: [{ id: j, reason: 'Only an owner can remove an owner' }, { id: p, reason: 'that’s you: leave in General instead' }] });
  expect((await members()).some((m) => m.member._id === s)).toBe(false);

  const r = await owner.mutation(api.members.removeMany, { workspaceId: ws, memberIds: [j, p, s, me] });
  expect(r).toEqual({ done: 2, skipped: [{ id: s, reason: 'gone' }, { id: me, reason: 'that’s you: leave in General instead' }] });
  expect((await members()).map((m) => m.member.name)).toEqual(['Rohit']);
});

test('keys: an admin revokes several at once, and their waiting runs end; one already revoked is skipped (KOB-147)', async () => {
  const { t, owner, priya, ws } = await world();
  const keys: { id: Id<'apiKeys'>; key: string }[] = [];
  for (const label of ['MacBook', 'ROG', 'Pi']) keys.push(await owner.mutation(api.keys.create, { workspaceId: ws, label }));
  const tokenHash = await sha256(keys[0].key);
  await t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@mac', action: 'checkin', args: {} });
  const agentId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'codex@mac')!.member._id;
  const runId = await owner.action(api.runs.start, { agentId, prompt: 'Tidy up' });
  await owner.mutation(api.keys.revoke, { keyId: keys[2].id });

  await expect(priya.mutation(api.keys.revokeMany, { workspaceId: ws, keyIds: [keys[0].id] })).rejects.toThrow(/Only an owner or admin/);
  const r = await owner.mutation(api.keys.revokeMany, { workspaceId: ws, keyIds: keys.map((k) => k.id) });
  expect(r).toEqual({ done: 2, skipped: [{ id: keys[2].id, reason: 'already revoked' }] });
  const listed = await owner.query(api.keys.list, { workspaceId: ws });
  expect(listed.every((k) => k.revoked)).toBe(true);
  expect((await t.run(async (ctx) => await ctx.db.get('runs', runId)))!.status).toBe('failed');
});

test('connections: a person revokes several of their own MCP connections; anyone else\'s is gone to them (KOB-147)', async () => {
  const { t, owner, priya, ws } = await world();
  const grant = (user: Id<'users'>, member: Id<'members'>, revokedAt?: number) =>
    t.run(async (ctx) => await ctx.db.insert('mcpGrants', { clientId: 'c', userId: user, memberId: member, workspaceId: ws, scope: 'read', resource: 'r', createdAt: Date.now(), ...(revokedAt ? { revokedAt } : {}) }));
  const who = async (name: string) => await t.run(async (ctx) => {
    const m = (await ctx.db.query('members').collect()).find((x) => x.name === name)!;
    return { user: m.userId!, member: m._id };
  });
  const r0 = await who('Rohit');
  const p0 = await who('Priya');
  const mine = [await grant(r0.user, r0.member), await grant(r0.user, r0.member)];
  const old = await grant(r0.user, r0.member, Date.now());
  const hers = await grant(p0.user, p0.member);

  const r = await owner.mutation(api.mcpOAuth.revokeMany, { grantIds: [...mine, old, hers] });
  expect(r).toEqual({ done: 2, skipped: [{ id: old, reason: 'already revoked' }, { id: hers, reason: 'gone' }] });
  expect((await t.run(async (ctx) => await ctx.db.get('mcpGrants', hers)))!.revokedAt).toBeUndefined();
  expect((await priya.mutation(api.mcpOAuth.revokeMany, { grantIds: [hers] })).done).toBe(1);
});

test('runs: someone with edit on agents cancels several at once; one that has ended is skipped (KOB-147)', async () => {
  const { t, owner, ws } = await world();
  const tokenHash = await sha256((await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' })).key);
  await t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@mac', action: 'checkin', args: {} });
  const agentId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'codex@mac')!.member._id;
  const runs: Id<'runs'>[] = [];
  for (const prompt of ['one', 'two', 'three']) runs.push(await owner.action(api.runs.start, { agentId, prompt }));
  await owner.mutation(api.runs.cancel, { runId: runs[2] });

  const r = await owner.mutation(api.runs.cancelMany, { workspaceId: ws, runIds: runs });
  expect(r).toEqual({ done: 2, skipped: [{ id: runs[2], reason: 'it already ended' }] });
  const statuses = await t.run(async (ctx) => await Promise.all(runs.map(async (id) => (await ctx.db.get('runs', id))!.status)));
  expect(statuses).toEqual(['cancelled', 'cancelled', 'cancelled']);
});
