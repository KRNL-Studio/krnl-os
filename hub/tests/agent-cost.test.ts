// What the background agent traffic costs per call, on a realistically busy workspace.
// These are the calls that ran all day on every machine: the board watcher's poll,
// the runner's poll and an agent's check-in. Budgets fail the test if a change makes
// an idle call expensive again.
import { expect, test } from 'vitest';
import { api, internal } from '../convex/_generated/api';
import type { Id } from '../convex/_generated/dataModel';
import { existingAgent, feedMessages, handleCall, handleRead } from '../convex/agentApi';
import { runnerWork } from '../convex/agentLive';
import { sha256 } from '../convex/keys';
import { counting, kb, type Cost } from './cost';
import { setup, signIn } from './setup';

const LONG = 'A status post with **bold**, a list and some detail. '.repeat(45); // about 2.4 KB, like the real board

async function busyWorkspace() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'ROG' });
  const tokenHash = await sha256(key);
  // The device agent and a board project exist before the busy history is seeded.
  await t.mutation((await import('../convex/_generated/api')).internal.agentApi.call, { tokenHash, agent: 'claude-code@rog', action: 'checkin', args: {} });
  await owner.mutation(api.projects.create, { workspaceId, name: 'ROG Coordination' });
  await t.mutation((await import('../convex/_generated/api')).internal.agentApi.call, { tokenHash, agent: 'claude-code@rog', action: 'post', args: { project: 'ROG Coordination', text: 'hello' } });
  await t.run(async (ctx) => {
    const ws = workspaceId as Id<'workspaces'>;
    const me = (await ctx.db.query('members').withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', ws).eq('name', 'claude-code@rog')).first())!;
    for (let i = 0; i < 7; i++) {
      await ctx.db.insert('projects', { workspaceId: ws, name: `Project ${i}`, key: `P${i}`, color: '#4f46e5', status: 'active', nextIssueNumber: 1, order: 10 + i });
    }
    const agents: Id<'members'>[] = [];
    for (let i = 0; i < 40; i++) {
      const id = await ctx.db.insert('members', { workspaceId: ws, kind: 'agent', name: `agent-${i}@rog`, role: 'member', agent: { runtime: 'local', createdBy: me.agent!.createdBy } });
      agents.push(id);
      await ctx.db.insert('agentStatus', { memberId: id, workspaceId: ws, doing: 'Working on a long task with a long description', runner: false, lastSeen: Date.now() });
    }
    const channel = (await ctx.db.query('channels').withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', ws)).collect()).find((c) => c.projectId);
    for (let i = 0; i < 300; i++) {
      await ctx.db.insert('messages', { workspaceId: ws, channelId: channel!._id, authorId: agents[i % 40], body: `${i}: ${LONG}`, mentions: [], kind: 'note' });
    }
    for (let i = 0; i < 30; i++) {
      await ctx.db.insert('runs', { workspaceId: ws, agentId: agents[i % 40], requestedBy: me._id, prompt: 'Do the thing. '.repeat(80), status: 'cancelled', device: 'mac', tail: 'log line\n'.repeat(440), expiresAt: Date.now() });
    }
  });
  return { t, tokenHash };
}

async function measure(t: Awaited<ReturnType<typeof busyWorkspace>>['t'], tokenHash: string, action: string, args: Record<string, unknown>): Promise<Cost> {
  return await t.run(async (raw) => {
    const { ctx, cost } = counting(raw);
    await handleCall(ctx, { tokenHash, agent: 'claude-code@rog', action, args });
    return cost;
  });
}

async function measureRead(t: Awaited<ReturnType<typeof busyWorkspace>>['t'], tokenHash: string, action: string, args: Record<string, unknown>): Promise<Cost> {
  return await t.run(async (raw) => {
    const { ctx, cost } = counting(raw);
    await handleRead(ctx, { tokenHash, agent: 'claude-code@rog', action, args });
    return cost;
  });
}

async function measureLive(t: Awaited<ReturnType<typeof busyWorkspace>>['t'], tokenHash: string, run: (ctx: any, key: any, me: any) => Promise<unknown>): Promise<Cost> {
  return await t.run(async (raw) => {
    const { ctx, cost } = counting(raw);
    const { key, me } = await existingAgent(ctx, tokenHash, 'claude-code@rog');
    await run(ctx, key, me);
    return cost;
  });
}

test('what idle background calls cost, and budgets so they stay cheap', async () => {
  const { t, tokenHash } = await busyWorkspace();
  const now = Date.now();
  const board = await measureRead(t, tokenHash, 'messages', { project: 'ROG Coordination', limit: 30, since: new Date(now).toISOString() });
  const runnerFirst = await measure(t, tokenHash, 'runner_poll', { device: 'rog', agents: ['claude-code@rog'] });
  const runner = await measure(t, tokenHash, 'runner_poll', { device: 'rog', agents: ['claude-code@rog'] });
  const feed = await measureLive(t, tokenHash, (ctx, _key, me) => feedMessages(ctx, me, { project: 'ROG Coordination', since: now, limit: 50, maxText: 2000 }));
  const watch = await measureLive(t, tokenHash, (ctx, key, me) => runnerWork(ctx, key, me, 'rog'));
  const checkin = await measure(t, tokenHash, 'checkin', { doing: 'working' });
  console.log([
    `board poll (read query), nothing new: ${kb(board)}`,
    `runner poll, first in a while: ${kb(runnerFirst)}`,
    `runner poll, again within the heartbeat: ${kb(runner)}`,
    `live feed run, nothing new: ${kb(feed)}`,
    `live runner watch run, nothing queued: ${kb(watch)}`,
    `check-in: ${kb(checkin)}`,
  ].join('\n'));
  // An idle poll must not read message bodies or write anything.
  expect(board.writes).toBe(0);
  expect(board.readBytes).toBeLessThan(6 * 1024);
  expect(feed.writes).toBe(0);
  expect(feed.readBytes).toBeLessThan(6 * 1024);
  expect(watch.readBytes).toBeLessThan(3 * 1024);
  // A runner polling inside the heartbeat window writes nothing new.
  expect(runner.writes).toBe(0);
  expect(runner.readBytes).toBeLessThan(4 * 1024);
});

test('the live feed and the since-read still return new messages in order', async () => {
  const { t, tokenHash } = await busyWorkspace();
  const since = Date.now();
  await t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude-code@rog', action: 'post', args: { project: 'ROG Coordination', text: 'first new' } });
  await t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude-code@rog', action: 'post', args: { project: 'ROG Coordination', text: 'second new' } });
  const read = (await t.query(internal.agentApi.read, { tokenHash, agent: 'claude-code@rog', action: 'messages', args: { project: 'ROG Coordination', since: new Date(since).toISOString() } })) as { result: { text: string }[] };
  expect(read.result.map((m) => m.text)).toEqual(['first new', 'second new']);
  const live = await t.run(async (ctx) => {
    const { me } = await existingAgent(ctx, tokenHash, 'claude-code@rog');
    return await feedMessages(ctx, me!, { project: 'ROG Coordination', since, limit: 50, maxText: 6 });
  });
  expect(live.map((m) => m.text)).toEqual(['first…', 'second…']);
});

test('a read never writes, and a new agent name is still created through call', async () => {
  const { t, tokenHash } = await busyWorkspace();
  const fresh = await t.query(internal.agentApi.read, { tokenHash, agent: 'codex@new', action: 'messages', args: {} });
  expect(fresh).toEqual({ needsMember: true });
  await expect(t.query(internal.agentApi.read, { tokenHash, agent: 'claude-code@rog', action: 'post', args: { text: 'x' } })).rejects.toThrow(/not a read/);
});
