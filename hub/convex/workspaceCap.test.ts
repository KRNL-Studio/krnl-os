// KOB-28: sign-up is open, so one account may create only so many workspaces (each may store 5 GB).
import { afterEach, expect, test, vi } from 'vitest';
import { api } from './_generated/api';
import { workspaceCap } from './workspaces';
import { setup, signIn } from '../tests/setup';

afterEach(() => vi.unstubAllEnvs());

const refusal = (p: Promise<unknown>) => p.then(() => null, (e) => (e as { data?: { code: string; message: string } }).data ?? null);

test('an account creates three workspaces and is then refused a fourth, with a plain message', async () => {
  const t = setup();
  const rohit = await signIn(t, 'Rohit');
  for (const name of ['One', 'Two', 'Three']) await rohit.mutation(api.workspaces.create, { name });
  const fourth = await refusal(rohit.mutation(api.workspaces.create, { name: 'Four' }));
  expect(fourth).toMatchObject({ code: 'limit_reached' });
  expect(fourth!.message).toBe(
    'One account can create up to 3 workspaces, and you have 3. To make room for another, email support@krnl.studio. You can still join any workspace you are invited to.',
  );
  expect(await rohit.query(api.workspaces.mine, {})).toHaveLength(3);
  // The cap is per account.
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.workspaces.create, { name: 'Priya' });
});

test('joining workspaces does not use up the cap, and a joined workspace does not count as created', async () => {
  const t = setup();
  const rohit = await signIn(t, 'Rohit');
  const priya = await signIn(t, 'Priya');
  for (const name of ['A', 'B', 'C']) {
    const id = await rohit.mutation(api.workspaces.create, { name });
    const { display } = await rohit.mutation(api.rooms.createCode, { workspaceId: id });
    await priya.mutation(api.rooms.enter, { code: display });
  }
  expect(await priya.query(api.workspaces.mine, {})).toHaveLength(3);
  await priya.mutation(api.workspaces.create, { name: 'Mine' });
  // Rohit is at the cap, and a room code still gets him into someone else's workspace.
  const room = await priya.mutation(api.workspaces.create, { name: 'Priya two' });
  const { display } = await priya.mutation(api.rooms.createCode, { workspaceId: room });
  await rohit.mutation(api.rooms.enter, { code: display });
  expect(await rohit.query(api.workspaces.mine, {})).toHaveLength(4);
});

test('ATLAS_WORKSPACE_CAP changes the cap, and an unreadable value keeps the default', async () => {
  const t = setup();
  const rohit = await signIn(t, 'Rohit');
  vi.stubEnv('ATLAS_WORKSPACE_CAP', '1');
  await rohit.mutation(api.workspaces.create, { name: 'One' });
  expect(await refusal(rohit.mutation(api.workspaces.create, { name: 'Two' }))).toMatchObject({
    code: 'limit_reached',
    message: expect.stringContaining('up to 1 workspace, and you have one.'),
  });
  vi.stubEnv('ATLAS_WORKSPACE_CAP', '5');
  await rohit.mutation(api.workspaces.create, { name: 'Two' });
  await rohit.mutation(api.workspaces.create, { name: 'Three' });
  await rohit.mutation(api.workspaces.create, { name: 'Four' });

  expect(workspaceCap(undefined)).toBe(3);
  for (const bad of ['', '  ', 'many', '2.5', '-1', 'Infinity']) expect(workspaceCap(bad), bad).toBe(3);
  expect(workspaceCap(' 7 ')).toBe(7);
  vi.stubEnv('ATLAS_WORKSPACE_CAP', '0');
  const closed = await refusal(rohit.mutation(api.workspaces.create, { name: 'Closed' }));
  expect(closed).toMatchObject({ code: 'limit_reached', message: expect.stringContaining('closed right now') });
});

test('an account already over the cap keeps what it has, and only new creation is refused', async () => {
  const t = setup();
  const rohit = await signIn(t, 'Rohit');
  const first = await rohit.mutation(api.workspaces.create, { name: 'First' });
  // Made before the cap existed: five more, written straight into the database.
  const userId = (await rohit.query(api.users.me, {}))!._id;
  await t.run(async (ctx: any) => {
    for (const name of ['Old 2', 'Old 3', 'Old 4', 'Old 5', 'Old 6']) {
      const workspaceId = await ctx.db.insert('workspaces', { name, color: 'blue', createdBy: userId });
      await ctx.db.insert('members', { workspaceId, kind: 'human', userId, name: 'Rohit', role: 'owner' });
    }
  });
  expect(await rohit.query(api.workspaces.mine, {})).toHaveLength(6);
  expect(await rohit.query(api.workspaces.get, { workspaceId: first })).toMatchObject({ workspace: { name: 'First' } });
  await rohit.mutation(api.projects.create, { workspaceId: first, name: 'Still works' });
  expect(await refusal(rohit.mutation(api.workspaces.create, { name: 'Seventh' }))).toMatchObject({ code: 'limit_reached' });
  expect(await rohit.query(api.workspaces.mine, {})).toHaveLength(6);
});
