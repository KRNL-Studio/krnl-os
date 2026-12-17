// KOB-17: deleting an account. Anyone can, with their email typed and a sign-in from the last 10 minutes, unless they
// are the only owner of a workspace others are in. For 7 days the account reaches nothing and can cancel. Then shared
// workspaces show "Deleted user", workspaces they were alone in go, their History goes, and their login is deleted.
import postgres from 'postgres';
import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { api } from './_generated/api';
import { runDueJobs } from '../server/engine/runtime';
import { setup, signIn } from '../tests/setup';

const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { max: 2, onnotice: () => {} });
afterAll(async () => {
  await sql.end();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

async function world() {
  const t = setup();
  const rohit = t.withIdentity({
    name: 'Rohit',
    email: 'rohit@example.com',
    tokenIdentifier: 'https://api.workos.com/user_management/client_test|user_01ROHIT',
    subject: 'user_01ROHIT',
    sessionId: 'session-rohit',
  });
  await rohit.mutation(api.users.ensure, {});
  const shared = await rohit.mutation(api.workspaces.create, { name: 'Shared' });
  const projectId = await rohit.mutation(api.projects.create, { workspaceId: shared, name: 'Launch' });
  const general = (await rohit.query(api.workspaces.get, { workspaceId: shared }))!.channels.find(
    (c) => c.projectId === projectId && c.name === 'general',
  )!._id;
  const { display } = await rohit.mutation(api.rooms.createCode, { workspaceId: shared });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const solo = await rohit.mutation(api.workspaces.create, { name: 'Solo' });
  const members = await rohit.query(api.members.list, { workspaceId: shared });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const me = (await rohit.query(api.users.me, {}))!;
  // Something of Rohit's own History.
  await t.run(async (ctx) => {
    await ctx.db.insert('historySessions', {
      userId: me._id,
      source: 'claude',
      sourceId: 'abc',
      title: 'Private session',
      project: 'atlas',
      startedAt: Date.now(),
      endedAt: Date.now(),
      messageCount: 0,
    });
  });
  const signedIn = (ago = 0) =>
    t.run(async (ctx) => {
      await ctx.db.insert('signIns', { sid: 'session-rohit', at: Date.now() - ago });
    });
  return { t, rohit, priya, shared, solo, general, me, rohitMember: id('Rohit'), priyaMember: id('Priya'), signedIn };
}

test('the only owner of a workspace others are in must hand it on first; the email and a recent sign-in are asked for', async () => {
  const w = await world();
  const ask = (confirm: string) => w.rohit.mutation(api.accountDeletion.schedule, { confirm });
  const preview = (await w.rohit.query(api.accountDeletion.preview, {}))!;
  expect(preview.blockers.map((b) => b.name)).toEqual(['Shared']);
  expect(preview.alone.map((b) => b.name)).toEqual(['Solo']);
  await w.signedIn();
  await expect(ask('rohit@example.com')).rejects.toThrow(/only owner of Shared/);
  await w.rohit.mutation(api.members.setRole, { memberId: w.priyaMember, role: 'owner' });
  await expect(ask('priya@example.com')).rejects.toThrow(/Type your email address exactly/);
  await w.t.run(async (ctx) => {
    for (const row of await ctx.db.query('signIns').take(10))
      await ctx.db.patch('signIns', row._id, { at: Date.now() - 11 * MINUTE });
  });
  await expect(ask('rohit@example.com')).rejects.toThrow(/Sign in again to confirm/);
  await w.signedIn();
  const { at } = await ask(' Rohit@Example.com ');
  expect(at).toBeGreaterThan(Date.now() + 7 * DAY - MINUTE);
  expect((await w.rohit.query(api.accountDeletion.preview, {}))!.deletion?.at).toBe(at);
});

test('an account with no email address is deleted by typing the words shown instead', async () => {
  const w = await world();
  const nomail = w.t.withIdentity({
    name: 'Sam',
    tokenIdentifier: 'https://api.workos.com/user_management/client_test|user_01SAM',
    subject: 'user_01SAM',
    sessionId: 'session-sam',
  });
  await nomail.mutation(api.users.ensure, {});
  expect((await nomail.query(api.accountDeletion.preview, {}))!.email).toBe('');
  await w.t.run(async (ctx) => {
    await ctx.db.insert('signIns', { sid: 'session-sam', at: Date.now() });
  });
  const ask = (confirm: string) => nomail.mutation(api.accountDeletion.schedule, { confirm });
  await expect(ask('')).rejects.toThrow(/Type DELETE MY ACCOUNT exactly/);
  await expect(ask('delete my account')).rejects.toThrow(/Type DELETE MY ACCOUNT exactly/);
  const { at } = await ask(' DELETE MY ACCOUNT ');
  expect((await nomail.query(api.accountDeletion.preview, {}))!.deletion?.at).toBe(at);
});

test('for 7 days the account reaches nothing, and cancelling brings it all back', async () => {
  const w = await world();
  await w.rohit.mutation(api.members.setRole, { memberId: w.priyaMember, role: 'owner' });
  await w.signedIn();
  await w.rohit.mutation(api.accountDeletion.schedule, { confirm: 'rohit@example.com' });
  expect(await w.rohit.query(api.workspaces.get, { workspaceId: w.shared })).toBeNull();
  await expect(w.rohit.mutation(api.messages.send, { channelId: w.general, body: 'still here?' })).rejects.toThrow();
  // Signing in still works, and offers to cancel.
  expect((await w.rohit.query(api.users.me, {}))!.deletion).toBeDefined();
  await w.rohit.mutation(api.accountDeletion.cancel, {});
  expect((await w.rohit.query(api.users.me, {}))!.deletion).toBeUndefined();
  await w.rohit.mutation(api.messages.send, { channelId: w.general, body: 'back' });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 8 * DAY);
  await w.t.withEngine(() => runDueJobs());
  expect(await w.rohit.query(api.users.me, {})).not.toBeNull();
});

test('on the day: "Deleted user" in shared workspaces, their own workspace and History gone, the login deleted', async () => {
  const w = await world();
  await w.rohit.mutation(api.messages.send, { channelId: w.general, body: 'A message that stays' });
  await w.rohit.mutation(api.members.setRole, { memberId: w.priyaMember, role: 'owner' });
  await w.signedIn();
  const { at } = await w.rohit.mutation(api.accountDeletion.schedule, { confirm: 'rohit@example.com' });

  vi.stubEnv('WORKOS_API_KEY', 'sk_test_workos');
  const calls: { url: string; method: string; auth: string | null }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? 'GET', auth: new Headers(init.headers).get('authorization') });
    return new Response(null, { status: 200 });
  });
  // Booking the deletion also started a run of it in the background, which reads the clock: let it end first,
  // so the sweep below is what runs the job.
  await w.t.finishInProgressScheduledFunctions();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at + 1);
  await w.t.withEngine(() => runDueJobs());
  await w.t.finishAllScheduledFunctions(() => {});

  // Priya still sees the message, now from "Deleted user", who is no longer a member.
  const feed = await w.priya.query(api.messages.list, {
    channelId: w.general,
    paginationOpts: { numItems: 10, cursor: null },
  });
  const kept = feed.page.find((m) => m.message.body === 'A message that stays')!;
  expect(kept).toBeDefined();
  const row = await w.t.run((ctx) => ctx.db.get('members', w.rohitMember));
  expect(row).toMatchObject({ name: 'Deleted user', removed: true });
  expect(row!.userId).toBeUndefined();
  // Nothing names the account any more, but the shared workspace's maker, an id that now leads nowhere. The workspace
  // he was alone in is gone.
  const naming = (await sql.unsafe(
    `select id, tbl from ${w.t.schema}.documents where (id = $1 or doc::text like $2) and tbl not in ('_scheduled_functions', 'deletions')`,
    [w.me._id, `%${w.me._id}%`],
  )) as unknown as { id: string; tbl: string }[];
  expect(naming).toEqual([{ id: w.shared, tbl: 'workspaces' }]);
  expect(await w.t.run((ctx) => ctx.db.get('users', w.me._id))).toBeNull();
  const solo = (await sql.unsafe(
    `select tbl from ${w.t.schema}.documents where (id = $1 or doc->>'workspaceId' = $1) and tbl not in ('_scheduled_functions', 'deletions')`,
    [w.solo],
  )) as unknown as { tbl: string }[];
  expect(solo).toEqual([]);
  // The WorkOS login was deleted, once.
  expect(calls).toEqual([
    {
      url: 'https://api.workos.com/user_management/users/user_01ROHIT',
      method: 'DELETE',
      auth: 'Bearer sk_test_workos',
    },
  ]);
  // Priya and the shared workspace are untouched.
  expect(await w.priya.query(api.workspaces.get, { workspaceId: w.shared })).not.toBeNull();
});

test('a login WorkOS will not delete yet is tried again later', async () => {
  const w = await world();
  await w.rohit.mutation(api.members.setRole, { memberId: w.priyaMember, role: 'owner' });
  await w.signedIn();
  const { at } = await w.rohit.mutation(api.accountDeletion.schedule, { confirm: 'rohit@example.com' });
  vi.stubEnv('WORKOS_API_KEY', 'sk_test_workos');
  let tries = 0;
  vi.stubGlobal('fetch', async () => new Response(null, { status: ++tries === 1 ? 503 : 200 }));
  await w.t.finishInProgressScheduledFunctions();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at + 1);
  await w.t.withEngine(() => runDueJobs());
  await w.t.finishAllScheduledFunctions(() => {});
  expect(tries).toBe(1);
  vi.setSystemTime(at + 2 * 60 * MINUTE);
  await w.t.withEngine(() => runDueJobs());
  await w.t.finishAllScheduledFunctions(() => {});
  expect(tries).toBe(2);
});
