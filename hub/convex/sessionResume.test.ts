// KOB-15: a mention of a session that has ended resumes it in a run (claude --resume, codex exec resume), but only for
// the device's owner, and never a session heard from in the last 10 minutes. One that is open hears it there.
import { expect, test } from 'vitest';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';

const A = '7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40';
const MINUTE = 60_000;

async function world() {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Resume' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const general = (await owner.query(api.workspaces.get, { workspaceId: ws }))!.channels.find(
    (c) => c.projectId === projectId && c.name === 'general',
  )!._id;
  const { id: keyId, key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'ROG' });
  const call = async (action: string, args: Record<string, unknown> = {}, session?: string) => {
    const r = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'claude-code@rog',
        action,
        args,
        ...(session ? { session: { cli: 'claude', id: session, cwd: '/home/rohit/Coding/atlas' } } : {}),
      }),
    });
    const out = (await r.json()) as { result?: any; error?: { message: string } };
    if (out.error) throw new Error(out.error.message);
    return out.result;
  };
  await call('checkin', {}, A);
  const poll = () => call('runner_poll', { device: 'rog', agents: ['claude-code@rog'], sealed: true, levels: true });
  await poll();
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const agentId = id('claude-code@rog');
  await owner.mutation(api.runLimits.update, {
    keyId,
    settings: { allowed: [id('Priya')], dailyLimit: 20, overrides: [] },
  });
  const sessionRow = () => t.run(async (ctx: any) => (await ctx.db.query('liveSessions').take(1))[0]);
  /** The session last heard from this long ago, and ended or not. */
  const quiet = async (ago: number, ended = false) => {
    const s = await sessionRow();
    await t.run(async (ctx: any) =>
      ctx.db.patch('liveSessions', s._id, {
        lastSeenAt: Date.now() - ago,
        endedAt: ended ? Date.now() - ago : undefined,
      }),
    );
    return s._id as Id<'liveSessions'>;
  };
  const runs = () => t.run(async (ctx: any) => ctx.db.query('runs').take(10)) as Promise<any[]>;
  const mention = (who: typeof owner, text: string) =>
    who.mutation(api.messages.send, { channelId: general, body: `<@${agentId}>#7f3a ${text}` });
  return { t, owner, priya, ws, call, poll, quiet, runs, mention, sessionRow };
}

test("the owner's mention of a session that ended resumes it, in the folder the CLI says it was made in", async () => {
  const w = await world();
  const sessionId = await w.quiet(15 * MINUTE, true);
  await w.mention(w.owner, 'pick up where you left off');
  const [run] = await w.runs();
  expect(run.resume).toEqual({ sessionId: A, live: sessionId });
  // The hub hands over the CLI's own id, and no path: the runner reads the folder from the CLI's files.
  const { runs } = await w.poll();
  expect(runs).toHaveLength(1);
  expect(runs[0].resume).toEqual({ sessionId: A, live: sessionId });
  // Its tools are this run's, not the conversation's: said up front, so the agent loads them instead of giving up.
  expect(runs[0].prompt).toContain('The KRNL OS tools are connected, from the krnl-os server. If they are deferred, load them first with tool search');
});

test('a session quiet for 10 minutes without ending is resumed as well', async () => {
  const w = await world();
  await w.quiet(11 * MINUTE);
  await w.mention(w.owner, 'are you there?');
  expect((await w.runs())[0].resume?.sessionId).toBe(A);
});

test('a session heard from in the last 10 minutes is never resumed', async () => {
  const w = await world();
  // Open: it hears the owner's mention itself, and no run starts.
  await w.quiet(2 * MINUTE);
  await w.mention(w.owner, 'rebase onto main');
  expect(await w.runs()).toEqual([]);
  // Ended a minute ago: a run starts, fresh.
  await w.quiet(MINUTE, true);
  await w.mention(w.owner, 'one more thing');
  const [run] = await w.runs();
  expect(run.resume).toBeUndefined();
});

test("someone else's mention never resumes the owner's session: their run starts fresh", async () => {
  const w = await world();
  await w.quiet(30 * MINUTE, true);
  await w.mention(w.priya, 'what were you working on?');
  const [run] = await w.runs();
  expect(run.resume).toBeUndefined();
  expect(run.preamble).not.toContain('earlier conversation');
});

test('a session heard from again before the run is handed over is not resumed by it', async () => {
  const w = await world();
  await w.quiet(20 * MINUTE, true);
  await w.mention(w.owner, 'carry on');
  expect((await w.runs())[0].resume?.sessionId).toBe(A);
  // The owner opened it again meanwhile: the run starts fresh rather than share its transcript.
  await w.call('checkin', {}, A);
  const { runs } = await w.poll();
  expect(runs).toHaveLength(1);
  expect(runs[0].resume).toBeUndefined();
  expect((await w.runs())[0].resume).toBeUndefined();
});

test('the Agents page shows the issue a session holds, while it holds it', async () => {
  const w = await world();
  const [issue] = await w.call('issue_add', { project: 'Resume', title: 'Tidy the resume flow' }, A);
  expect((await w.owner.query(api.liveSessions.mine, { workspaceId: w.ws }))[0].issue).toBeUndefined();
  await w.call('issue_update', { id: issue.key, claim: true }, A);
  const [shown] = await w.owner.query(api.liveSessions.mine, { workspaceId: w.ws });
  expect(shown.issue).toMatchObject({ key: issue.key, title: 'Tidy the resume flow' });
  // Finishing it lets the claim go, and the session shows no issue.
  await w.call('issue_update', { id: issue.key, status: 'done' }, A);
  expect((await w.owner.query(api.liveSessions.mine, { workspaceId: w.ws }))[0].issue).toBeUndefined();
  // Priya sees nobody's sessions.
  expect(await w.priya.query(api.liveSessions.mine, { workspaceId: w.ws })).toEqual([]);
});
