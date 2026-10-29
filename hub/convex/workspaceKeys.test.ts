// KOB-144: workspace API keys. An owner makes one in Settings for an agent, limited to chosen projects, read or write,
// for a year at most. It has no device: it decides nothing an owner decides, runs no work and reads no history.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

const DAY = 24 * 60 * 60_000;

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const other = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Other' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const memberId = async (who: string) =>
    (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === who)!.member._id;
  /** A call over HTTP, as a bot holding the key makes it: through the dispatcher and its checks. */
  const http = (key: string) => async (action: string, args: object = {}, agent = 'release-bot') => {
    const res = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent, action, args }),
    });
    return { status: res.status, ...((await res.json()) as { result?: any; error?: { code: string; message: string } }) };
  };
  return { t, owner, priya, ws, vale, other, memberId, http };
}

test('only an owner makes a workspace key, for chosen projects and a year at most, and it is shown once (KOB-144)', async () => {
  const { t, owner, priya, ws, vale, memberId } = await world();
  const make = { workspaceId: ws, name: 'release-bot', projectIds: [vale], level: 'write' as const, days: 30 };

  await expect(priya.mutation(api.keys.createWorkspaceKey, make)).rejects.toThrow(/role: only an owner can make a workspace API key/);
  await owner.mutation(api.members.setRole, { memberId: await memberId('Priya'), role: 'admin' });
  await expect(priya.mutation(api.keys.createWorkspaceKey, make)).rejects.toThrow(/role: only an owner can make a workspace API key/);

  await expect(owner.mutation(api.keys.createWorkspaceKey, { ...make, days: 366 })).rejects.toThrow(/days: .*a year/);
  await expect(owner.mutation(api.keys.createWorkspaceKey, { ...make, days: 0 })).rejects.toThrow(/days: .*a year/);
  await expect(owner.mutation(api.keys.createWorkspaceKey, { ...make, projectIds: [] })).rejects.toThrow(/projects: choose at least one/);
  await expect(owner.mutation(api.keys.createWorkspaceKey, { ...make, name: 'Priya' })).rejects.toThrow(/name: .*Priya.* already/);
  const elsewhere = await owner.mutation(api.workspaces.create, { name: 'Elsewhere' });
  const theirs = await owner.mutation(api.projects.create, { workspaceId: elsewhere, name: 'Theirs' });
  await expect(owner.mutation(api.keys.createWorkspaceKey, { ...make, projectIds: [theirs] })).rejects.toThrow(/projects: .*not a project in this workspace/);

  const before = Date.now();
  const made = await owner.mutation(api.keys.createWorkspaceKey, make);
  expect(made.key).toMatch(/^atlas_/);
  const listed = await owner.query(api.keys.workspaceKeys, { workspaceId: ws });
  expect(listed).toEqual([
    expect.objectContaining({ _id: made.id, name: 'release-bot', hint: made.key.slice(-4), level: 'write', projects: [{ _id: vale, name: 'Vale' }], revoked: false }),
  ]);
  expect(listed[0].expiresAt).toBeGreaterThanOrEqual(before + 30 * DAY);
  expect(listed[0].expiresAt).toBeLessThanOrEqual(Date.now() + 30 * DAY);
  expect(JSON.stringify(listed)).not.toContain(made.key);
  // Only owners see them, and they are not device keys.
  expect(await priya.query(api.keys.workspaceKeys, { workspaceId: ws })).toEqual([]);
  expect((await owner.query(api.keys.list, { workspaceId: ws })).map((k) => k._id)).not.toContain(made.id);
  // Its agent is a member at once, with no grant of its own: the key's projects are its access.
  const agent = await t.run((ctx) => ctx.db.get('members', made.agentId));
  expect(agent).toMatchObject({ kind: 'agent', name: 'release-bot', role: 'member', agent: { keyId: made.id } });
  expect(await t.run((ctx) => ctx.db.query('grants').withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', made.agentId)).collect())).toEqual([]);
});

test('a write key acts as its agent in its projects only, and decides, runs and remembers nothing (KOB-144)', async () => {
  const { t, owner, ws, vale, other, http } = await world();
  const { key, agentId } = await owner.mutation(api.keys.createWorkspaceKey, { workspaceId: ws, name: 'release-bot', projectIds: [vale], level: 'write', days: 7 });
  const call = http(key);

  // Whatever name it gives, it is the key's agent.
  expect((await call('checkin', {}, 'claude-code@somewhere')).result.you).toBe('release-bot');
  expect((await call('projects')).result.map((p: { name: string }) => p.name)).toEqual(['Vale']);
  const made = await call('issue_add', { project: 'Vale', title: 'Ship notes' });
  expect(made.status).toBe(200);
  expect((await call('issue_add', { project: 'Other', title: 'Not here' })).error?.message).toMatch(/Other|project/i);
  expect(await t.run(async (ctx) => (await ctx.db.query('issues').withIndex('by_projectId_and_number', (q) => q.eq('projectId', other)).collect()).length)).toBe(0);

  // An owner's decision: refused, naming the rule, never decided as the owner who made the key.
  const channel = await owner.mutation(api.channels.create, { workspaceId: ws, projectId: vale, name: 'launch' });
  const decide = await call('channel_update', { channel: '#launch', project: 'Vale', archived: true });
  expect(decide.status).toBe(403);
  expect(decide.error?.message).toMatch(/key: an agent on a workspace API key decides nothing an owner or admin decides/);
  expect((await t.run((ctx) => ctx.db.get('channels', channel)))!.archivedAt).toBeUndefined();
  // No runs: it summons nobody, no runner works on it, and nobody can start it.
  expect((await call('run_claim', { id: 'x', device: 'd', runner: 'r' })).error?.message).toMatch(/key: a workspace API key has no device/);
  const mac = await sha256((await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' })).key);
  await t.mutation(internal.agentApi.call, { tokenHash: mac, agent: 'codex@mac', action: 'checkin', args: {} });
  const summoned = await call('summon', { to: 'codex@mac', prompt: 'Draft the notes', project: 'Vale' });
  expect(summoned.status).toBe(403);
  expect(summoned.error?.message).toMatch(/edit access to agents/);
  const started = await owner.action(api.runs.start, { agentId, prompt: 'Draft the notes' }).catch((e: Error) => e);
  expect(String(started)).toMatch(/release-bot is on a workspace API key, so KRNL OS cannot start it/);
  // And no one's history.
  expect((await call('history_search', { query: 'notes' })).error?.message).toMatch(/key: history is private to the owner's own devices; a workspace API key reads no one's history/);
});

test('a read key reads its projects, and its writes are refused at the API and by its rights (KOB-144)', async () => {
  const { t, owner, ws, vale, http } = await world();
  await owner.mutation(api.issues.create, { projectId: vale, title: 'Existing' });
  const { key } = await owner.mutation(api.keys.createWorkspaceKey, { workspaceId: ws, name: 'reader', projectIds: [vale], level: 'read', days: 90 });
  const call = http(key);

  expect((await call('checkin', {}, 'reader')).status).toBe(200);
  expect((await call('issues', { project: 'Vale' })).result.issues.map((i: { title: string }) => i.title)).toEqual(['Existing']);
  const refused = await call('issue_add', { project: 'Vale', title: 'Nope' });
  expect(refused.status).toBe(403);
  expect(refused.error?.message).toMatch(/level: this workspace API key is read-only, so it cannot use issue_add/);
  // Past the dispatcher too, its rights alone refuse it.
  const direct = t.mutation(internal.agentApi.call, { tokenHash: await sha256(key), agent: 'reader', action: 'issue_add', args: { project: 'Vale', title: 'Nope' } });
  await expect(direct).rejects.toThrow(/You need edit access to issues/);
  expect(await t.run(async (ctx) => (await ctx.db.query('issues').withIndex('by_projectId_and_number', (q) => q.eq('projectId', vale)).collect()).map((i) => i.title))).toEqual(['Existing']);
});

test('an expired key is refused with the day it expired, and a revoked one stops at once (KOB-144)', async () => {
  const { t, owner, ws, vale, http } = await world();
  const expiring = await owner.mutation(api.keys.createWorkspaceKey, { workspaceId: ws, name: 'short-lived', projectIds: [vale], level: 'write', days: 7 });
  const revoking = await owner.mutation(api.keys.createWorkspaceKey, { workspaceId: ws, name: 'revoked-bot', projectIds: [vale], level: 'write', days: 7 });
  expect((await http(expiring.key)('checkin')).status).toBe(200);
  expect((await http(revoking.key)('checkin')).status).toBe(200);

  await t.run(async (ctx) => {
    const k = (await ctx.db.get('apiKeys', expiring.id))!;
    await ctx.db.patch('apiKeys', expiring.id, { scope: { ...k.scope!, expiresAt: Date.UTC(2026, 0, 2, 12) } });
  });
  const expired = await http(expiring.key)('issues', { project: 'Vale' });
  expect(expired.status).toBe(401);
  expect(expired.error?.message).toMatch(/This workspace API key expired on 2 January 2026/);

  await owner.mutation(api.keys.revoke, { keyId: revoking.id });
  const revoked = await http(revoking.key)('issues', { project: 'Vale' });
  expect(revoked.status).toBe(401);
  expect((await owner.query(api.keys.workspaceKeys, { workspaceId: ws })).find((k) => k._id === revoking.id)?.revoked).toBe(true);
});
