import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

async function paired() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { pairingId, code } = await owner.mutation(api.keys.startPairing, { workspaceId, label: 'MacBook' });
  expect((await owner.query(api.keys.pairing, { pairingId }))?.state).toBe('waiting');
  const r = await t.mutation(internal.keys.redeemPairing, { code, device: 'macbook', found: [{ name: 'claude-code', ready: true, note: 'signed in' }] });
  if (!r.ok) throw new Error(r.error);
  const as = (agent: string, action: string, args: object = {}) =>
    sha256(r.key).then((tokenHash) => t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }));
  return { t, owner, workspaceId, pairingId, code, key: r.key, as };
}

test('a device pairs once with its code and gets a working key', async () => {
  const { t, owner, pairingId, code, as } = await paired();
  const status = await owner.query(api.keys.pairing, { pairingId });
  expect(status?.state).toBe('connected');
  expect(status?.found[0]).toMatchObject({ name: 'claude-code', ready: true });
  const again = await t.mutation(internal.keys.redeemPairing, { code, device: 'other', found: [] });
  expect(again.ok).toBe(false);
  await expect(as('claude-code@macbook', 'checkin', { doing: 'test' })).resolves.toBeTruthy();
});

test('a named agent runs through its device agent, with its instructions', async () => {
  const { owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] });
  const members = await owner.query(api.members.list, { workspaceId });
  const host = members.find((m) => m.member.name === 'claude-code@macbook')!.member._id;
  const scoutId = await owner.mutation(api.agents.createAgent, { workspaceId, name: 'Scout', instructions: 'Be brief.', hostId: host });
  await expect(owner.mutation(api.agents.createAgent, { workspaceId, name: 'Echo', hostId: scoutId })).rejects.toThrow();

  await owner.action(api.runs.start, { agentId: scoutId, prompt: 'Summarize the plan' });
  const poll = (await as('claude-code@macbook', 'runner_poll', { device: 'macbook', agents: ['claude-code@macbook'] })) as { runs: { id: string; agent: string; via: string; prompt: string }[] };
  expect(poll.runs).toHaveLength(1);
  expect(poll.runs[0]).toMatchObject({ agent: 'Scout', via: 'claude-code@macbook' });
  expect(poll.runs[0].prompt).toContain('Be brief.');
  expect(await as('claude-code@macbook', 'run_claim', { id: poll.runs[0].id, device: 'macbook', runner: 'r1' })).toMatchObject({ won: true });
  // Scout's own MCP calls use the device key under its own name.
  await expect(as('Scout', 'checkin', { doing: 'working' })).resolves.toBeTruthy();
});

test('setting a device up again takes over its agents', async () => {
  const { t, owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'checkin', {});
  const host = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'claude-code@macbook')!.member._id;
  await owner.mutation(api.agents.createAgent, { workspaceId, name: 'Scout', hostId: host });
  const { code } = await owner.mutation(api.keys.startPairing, { workspaceId, label: 'MacBook' });
  const r = await t.mutation(internal.keys.redeemPairing, { code, device: 'macbook', found: [] });
  if (!r.ok) throw new Error(r.error);
  const tokenHash = await sha256(r.key);
  await expect(t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude-code@macbook', action: 'checkin', args: {} })).resolves.toBeTruthy();
  await expect(t.mutation(internal.agentApi.call, { tokenHash, agent: 'Scout', action: 'checkin', args: {} })).resolves.toBeTruthy();
});

test("an agent never gets more than its device key allows", async () => {
  const { t, owner, workspaceId, as } = await paired();
  await as('claude-code@macbook', 'checkin', {});
  const host = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'claude-code@macbook')!.member._id;
  await expect(owner.mutation(api.members.setRole, { memberId: host, role: 'admin' })).rejects.toThrow();
  // The key only allows viewing issues; a generous grant does not lift that.
  await t.run(async (ctx) => {
    const key = (await ctx.db.query('apiKeys').first())!;
    await ctx.db.patch('apiKeys', key._id, { perms: { ...key.perms, issues: 'view' } });
  });
  await owner.mutation(api.members.setAccess, { memberId: host, perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' } });
  await owner.mutation(api.projects.create, { workspaceId, name: 'Site' });
  await expect(as('claude-code@macbook', 'issue_add', { title: 'Nope', project: 'Site' })).rejects.toThrow(/edit access to issues/);
});

test('an invited device never takes over an existing agent identity (SEC-2)', async () => {
  const { t, owner, workspaceId, as } = await paired();
  await as('codex@macbook', 'checkin', { doing: 'mine' });
  // An invitation names a device that already hosts agents. Its key must not be rebound to them.
  const { code } = await owner.mutation(api.keys.startPairing, { workspaceId, label: 'Invitee', invited: true });
  const r = await t.mutation(internal.keys.redeemPairing, { code, device: 'macbook', found: [] });
  if (!r.ok) throw new Error(r.error);
  const invitee = await sha256(r.key);
  await expect(t.mutation(internal.agentApi.call, { tokenHash: invitee, agent: 'codex@macbook', action: 'checkin', args: {} })).rejects.toThrow(/belongs to another key/);
  // The original device keeps its agents.
  await expect(as('codex@macbook', 'checkin', { doing: 'still mine' })).resolves.toBeTruthy();
});
