// KOB-17: deleting a workspace. An owner asks, with its name typed and a sign-in from the last 10 minutes. For 14 days
// it is read-only, its device keys stop and nobody joins, and an owner can cancel. Then every row and file goes.
import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import { recordUpload, runDueJobs } from '../server/engine/runtime';
import { setup, signIn } from '../tests/setup';

const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { max: 2, onnotice: () => {} });
afterAll(async () => {
  await sql.end();
});
afterEach(() => {
  vi.useRealTimers();
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

async function world() {
  const t = setup();
  // Rohit signs in with a session of his own, so a test can say when it started.
  const rohit = t.withIdentity({
    name: 'Rohit',
    email: 'rohit@example.com',
    tokenIdentifier: 'test|Rohit',
    subject: 'Rohit',
    sessionId: 'session-rohit',
  });
  await rohit.mutation(api.users.ensure, {});
  const ws = await rohit.mutation(api.workspaces.create, { name: 'Audit Co' });
  const projectId = await rohit.mutation(api.projects.create, { workspaceId: ws, name: 'Launch' });
  const general = (await rohit.query(api.workspaces.get, { workspaceId: ws }))!.channels.find(
    (c) => c.projectId === projectId && c.name === 'general',
  )!._id;
  const { display } = await rohit.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const { key } = await rohit.mutation(api.keys.create, { workspaceId: ws, label: 'ROG' });
  const agent = async (action: string, args: Record<string, unknown> = {}) => {
    const r = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'claude-code@rog', action, args }),
    });
    const out = (await r.json()) as { result?: unknown; error?: { message: string } };
    if (out.error) throw new Error(out.error.message);
    return out.result;
  };
  await agent('checkin');
  /** Rohit's session started this long ago. */
  const signedIn = (ago = 0) =>
    t.run(async (ctx) => {
      await ctx.db.insert('signIns', { sid: 'session-rohit', at: Date.now() - ago });
    });
  const say = (who: typeof rohit, body: string) => who.mutation(api.messages.send, { channelId: general, body });
  return { t, rohit, priya, ws, projectId, general, display, agent, signedIn, say };
}

test('only an owner, with the name typed and a sign-in from the last 10 minutes, can ask', async () => {
  const w = await world();
  const priyaId = (await w.rohit.query(api.members.list, { workspaceId: w.ws })).find((m) => m.member.name === 'Priya')!
    .member._id;
  const ask = (who: typeof w.rohit, confirm: string) =>
    who.mutation(api.workspaceDeletion.schedule, { workspaceId: w.ws, confirm });
  await expect(ask(w.priya, 'Audit Co')).rejects.toThrow(/Only an owner can delete a workspace/);
  await w.rohit.mutation(api.members.setRole, { memberId: priyaId, role: 'owner' });
  await expect(ask(w.rohit, 'Audit')).rejects.toThrow(/Type the workspace name exactly/);
  // No sign-in noted for this session, then one from 11 minutes ago: sign in again.
  await expect(ask(w.rohit, 'Audit Co')).rejects.toThrow(/Sign in again to confirm/);
  await w.signedIn(11 * MINUTE);
  await expect(ask(w.rohit, 'Audit Co')).rejects.toThrow(/Sign in again to confirm/);
  await w.signedIn(2 * MINUTE);
  const { at } = await ask(w.rohit, ' Audit Co ');
  expect(at).toBeGreaterThan(Date.now() + 14 * DAY - MINUTE);
  expect(at).toBeLessThanOrEqual(Date.now() + 14 * DAY);
  await expect(ask(w.rohit, 'Audit Co')).rejects.toThrow(/being deleted already/);
  // Priya, an owner too, hears of it in her inbox; Rohit, who asked, does not.
  const told = await w.priya.query(api.inbox.list, { workspaceId: w.ws });
  expect(told.filter((x) => x.n.kind === 'workspace').map((x) => x.n.title)).toEqual([
    'Rohit asked to delete Audit Co',
  ]);
  expect((await w.rohit.query(api.inbox.list, { workspaceId: w.ws })).some((x) => x.n.kind === 'workspace')).toBe(
    false,
  );
});

test('for 14 days it is read-only: nothing is written, keys stop, nobody joins; an owner can cancel', async () => {
  const w = await world();
  await w.say(w.rohit, 'before');
  await w.signedIn();
  await w.rohit.mutation(api.workspaceDeletion.schedule, { workspaceId: w.ws, confirm: 'Audit Co' });

  const shown = (await w.rohit.query(api.workspaces.get, { workspaceId: w.ws }))!;
  expect(shown.workspace.deletion?.at).toBeGreaterThan(Date.now());
  expect(Object.values(shown.perms)).toEqual(['view', 'view', 'view', 'view', 'view']);
  await expect(w.say(w.rohit, 'after')).rejects.toThrow(/read-only: it will be deleted on/);
  await expect(w.say(w.priya, 'after')).rejects.toThrow(/read-only/);
  await expect(
    w.rohit.mutation(api.issues.create, { projectId: w.projectId, title: 'One more thing' }),
  ).rejects.toThrow(/read-only/);
  await expect(w.rohit.mutation(api.projects.create, { workspaceId: w.ws, name: 'New' })).rejects.toThrow(/read-only/);
  await expect(w.rohit.mutation(api.keys.create, { workspaceId: w.ws, label: 'Mac' })).rejects.toThrow(/read-only/);
  await expect(w.agent('checkin')).rejects.toThrow(/read-only/);
  const anna = await signIn(w.t, 'Anna');
  expect(await anna.mutation(api.rooms.enter, { code: w.display })).toEqual({
    ok: false,
    error: 'That workspace is being deleted.',
  });
  // What is there can still be read, and exported.
  expect((await w.rohit.query(api.exports.plan, { workspaceId: w.ws })).scope).toBe('workspace');

  // Priya is not an owner, so she cannot cancel; Rohit can, and everything works again.
  await expect(w.priya.mutation(api.workspaceDeletion.cancel, { workspaceId: w.ws })).rejects.toThrow(/Only an owner/);
  await w.rohit.mutation(api.workspaceDeletion.cancel, { workspaceId: w.ws });
  expect((await w.rohit.query(api.workspaces.get, { workspaceId: w.ws }))!.workspace.deletion).toBeUndefined();
  await w.say(w.rohit, 'back again');
  await w.agent('checkin');
  // The cancelled purge never runs.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 15 * DAY);
  await w.t.withEngine(() => runDueJobs());
  expect(await w.rohit.query(api.workspaces.get, { workspaceId: w.ws })).not.toBeNull();
});

test('on the day, every row and file of the workspace goes, and nothing of anyone else’s', async () => {
  const w = await world();
  await w.say(w.rohit, 'a message that goes');
  await w.agent('issue_add', { project: 'Launch', title: 'An issue that goes' });
  // A file, with its bytes in Postgres.
  const bytes = 'image bytes';
  const fileKey = `postgres-${Math.random().toString(36).slice(2)}`;
  const owner = (await w.rohit.query(api.workspaces.get, { workspaceId: w.ws }))!.me._id;
  await w.t.run(async () => {}); // the engine is on this test's schema
  await sql.unsafe(
    `insert into ${w.t.schema}.files (id, content, content_type, size) values ($1, $2, 'image/png', $3)`,
    [fileKey, Buffer.from(bytes), bytes.length],
  );
  await w.t.withEngine(() => recordUpload({
    path: fileKey,
    store: 'postgres',
    key: fileKey,
    workspaceId: w.ws,
    owner,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('base64'),
    contentType: 'image/png',
  }));
  // Someone else's workspace, which stays.
  const other = await w.priya.mutation(api.workspaces.create, { name: 'Priya’s own' });

  await w.signedIn();
  const { at } = await w.rohit.mutation(api.workspaceDeletion.schedule, { workspaceId: w.ws, confirm: 'Audit Co' });
  const rowsOf = async (id: string) =>
    (await sql.unsafe(
      `select tbl from ${w.t.schema}.documents where (id = $1 or doc->>'workspaceId' = $1) and tbl <> '_scheduled_functions' and tbl <> 'deletions'`,
      [id],
    )) as unknown as { tbl: string }[];
  expect((await rowsOf(w.ws)).length).toBeGreaterThan(10);

  // Booking the deletion also started a run of it in the background, which reads the job, then the clock, and
  // leaves a job that is not due. Each test here lets those runs end before it moves the clock: on a busy
  // machine one read the moved clock, found the job due and ran it beside the test's own sweep.
  await w.t.finishInProgressScheduledFunctions();
  // A day early, nothing happens.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at - DAY);
  await w.t.withEngine(() => runDueJobs());
  expect((await rowsOf(w.ws)).length).toBeGreaterThan(10);

  vi.setSystemTime(at + 1);
  await w.t.withEngine(() => runDueJobs());
  await w.t.finishAllScheduledFunctions(() => {});
  expect(await rowsOf(w.ws)).toEqual([]);
  const left = (await sql.unsafe(`select id from ${w.t.schema}.files where id = $1`, [fileKey])) as unknown[];
  expect(left).toEqual([]);
  // The log says a workspace went, and when; nothing about what was in it.
  const [log] = (await sql.unsafe(
    `select doc from ${w.t.schema}.documents where tbl = 'deletions' and doc->>'rootId' = $1`,
    [w.ws],
  )) as unknown as { doc: Record<string, unknown> }[];
  expect(log.doc).toMatchObject({ kind: 'workspace', rootId: w.ws });
  expect(log.doc.finishedAt).toBeDefined();
  // Priya's own workspace, and both people, are still there.
  expect((await rowsOf(other)).length).toBeGreaterThan(0);
  expect(await w.priya.query(api.workspaces.get, { workspaceId: other })).not.toBeNull();
  expect(await w.rohit.query(api.users.me, {})).not.toBeNull();
});

test('workspace and account cancellation expire at the deletion deadline', async () => {
  const w = await world();
  await w.signedIn();
  const { at } = await w.rohit.mutation(api.workspaceDeletion.schedule, { workspaceId: w.ws, confirm: 'Audit Co' });
  const userId = (await w.priya.query(api.users.me, {}))!._id;
  await w.t.run(async (ctx) => {
    const job = await ctx.scheduler.runAt(at, internal.accountDeletion.due, { userId });
    await ctx.db.patch('users', userId, { deletion: { at, requestedAt: Date.now(), job } });
  });
  await w.t.finishInProgressScheduledFunctions();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
  const results = await Promise.allSettled([
    w.rohit.mutation(api.workspaceDeletion.cancel, { workspaceId: w.ws }),
    w.priya.mutation(api.accountDeletion.cancel, {}),
  ]);
  for (const result of results) {
    expect(result).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('The cancellation period has ended') }) });
  }
  expect(await w.t.run(async (ctx) => [
    (await ctx.db.get('workspaces', w.ws))?.deletion?.at,
    (await ctx.db.get('users', userId))?.deletion?.at,
  ])).toEqual([at, at]);
});

test.each([true, false])('a rolled-back deletion due job retries with backoff (lock clears: %s)', async (clears) => {
  const w = await world();
  await w.signedIn();
  const { at } = await w.rohit.mutation(api.workspaceDeletion.schedule, { workspaceId: w.ws, confirm: 'Audit Co' });
  const job = (await w.rohit.query(api.workspaces.get, { workspaceId: w.ws }))!.workspace.deletion!.job;
  const runJobs = () => w.t.withEngine(() => runDueJobs());
  const readJob = async () => (await sql.unsafe(`select doc from ${w.t.schema}.documents where id = $1`, [job]))[0].doc;
  await sql.unsafe(`create function ${w.t.schema}.block_delete() returns trigger language plpgsql as $$
    begin raise exception 'Workspace is busy' using errcode = '55P03'; end $$;
    create trigger block_delete before delete on ${w.t.schema}.documents
    for each row when (old.tbl = 'workspaces') execute function ${w.t.schema}.block_delete()`);
  await w.t.finishInProgressScheduledFunctions();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
  for (const [retry, delay] of [60_000, 120_000, 240_000].entries()) {
    const next = Date.now() + delay;
    await runJobs();
    expect(await readJob()).toMatchObject({ scheduledTime: next, deletionRetries: retry + 1, state: { kind: 'pending' } });
    expect(await w.rohit.query(api.workspaces.get, { workspaceId: w.ws })).not.toBeNull();
    vi.setSystemTime(next - 1);
    expect(await runJobs()).toBe(0);
    vi.setSystemTime(next);
  }
  if (clears) await sql.unsafe(`drop trigger block_delete on ${w.t.schema}.documents`);
  await runJobs();
  expect(await readJob()).toMatchObject({ state: { kind: clears ? 'success' : 'failed' }, completedTime: Date.now() });
  expect((await w.rohit.query(api.workspaces.get, { workspaceId: w.ws })) === null).toBe(clears);
});
