import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const site = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Website' });
  const workspaceCode = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: workspaceCode.display });
  const valeCode = await owner.mutation(api.rooms.createCode, {
    workspaceId: ws,
    projectId: vale,
    perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' },
  });
  const guest = await signIn(t, 'Client');
  await guest.mutation(api.rooms.enter, { code: valeCode.display });
  return { t, owner, ws, vale, site, priya, guest };
}

const byName = <T extends { name: string }>(rows: T[]) => Object.fromEntries(rows.map((r) => [r.name, r]));

test('a project lists everyone who can reach it, and how', async () => {
  const { owner, vale, site } = await world();
  const people = byName(await owner.query(api.members.ofProject, { projectId: vale }));
  expect(Object.keys(people).sort()).toEqual(['Client', 'Priya', 'Rohit']);
  expect(people.Rohit).toMatchObject({ via: 'admin', role: 'owner' });
  expect(people.Priya).toMatchObject({ via: 'workspace', role: 'member' });
  expect(people.Client).toMatchObject({ via: 'project', role: 'guest', perms: { docs: 'view', agents: 'none' } });

  // The guest came in through Vale's code, so Website does not list them.
  const website = await owner.query(api.members.ofProject, { projectId: site });
  expect(website.map((p) => p.name).sort()).toEqual(['Priya', 'Rohit']);
});

test('what each person may do is for admins only', async () => {
  const { priya, guest, vale } = await world();
  for (const viewer of [priya, guest]) {
    const rows = await viewer.query(api.members.ofProject, { projectId: vale });
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.perms === undefined)).toBe(true);
  }
});

test('nobody learns who is in a project they cannot see', async () => {
  const { t, guest, site } = await world();
  expect(await guest.query(api.members.ofProject, { projectId: site })).toEqual([]);
  const stranger = await signIn(t, 'Stranger');
  expect(await stranger.query(api.members.ofProject, { projectId: site })).toEqual([]);
});

test('a project lists someone who joined after 500 people who cannot reach it', async () => {
  const { t, owner, ws, vale } = await world();
  await t.run(async (ctx: any) => {
    for (let i = 1; i <= 500; i++) await ctx.db.insert('members', { workspaceId: ws, kind: 'human', name: `Elsewhere ${i}`, role: 'guest' });
  });
  const code = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: vale, perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } });
  const late = await signIn(t, 'Late');
  await late.mutation(api.rooms.enter, { code: code.display });
  expect((await owner.query(api.members.ofProject, { projectId: vale })).map((p) => p.name)).toContain('Late');
});
