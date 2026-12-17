import { expect, test, vi } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale by ResumeGuru' });
  const site = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Website' });
  return { t, owner, ws, vale, site };
}

test('creating a workspace makes you its owner with a general channel', async () => {
  const { owner, ws } = await world();
  const w = await owner.query(api.workspaces.get, { workspaceId: ws });
  expect(w!.me.role).toBe('owner');
  expect(w!.projects.map((p) => p.project.key)).toEqual(['VBR', 'WEB']);
  expect(w!.channels.map((c) => c.name)).toEqual(['general', 'general', 'general']);
});

test('a project code lets a guest into that project only', async () => {
  const { t, owner, ws, vale } = await world();
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: vale });
  const guest = await signIn(t, 'Manmeet');
  expect(await guest.query(api.workspaces.get, { workspaceId: ws })).toBeNull();

  const r = await guest.mutation(api.rooms.enter, { code: display.toLowerCase() });
  expect(r).toMatchObject({ workspaceId: ws, projectId: vale });

  const w = await guest.query(api.workspaces.get, { workspaceId: ws });
  expect(w!.me.role).toBe('guest');
  expect(w!.projects.map((p) => p.project._id)).toEqual([vale]);
  // The workspace #general is out of reach; the project's channel is in.
  expect(w!.channels.every((c) => c.projectId === vale)).toBe(true);
  await expect(guest.mutation(api.projects.create, { workspaceId: ws, name: 'Mine' })).rejects.toThrow(/Guests cannot/);
  await expect(guest.mutation(api.rooms.createCode, { workspaceId: ws })).rejects.toThrow(/owner or admin/);
});

test('a workspace code makes a member who sees every project', async () => {
  const { t, owner, ws } = await world();
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const w = await priya.query(api.workspaces.get, { workspaceId: ws });
  expect(w!.me.role).toBe('member');
  expect(w!.projects).toHaveLength(2);
});

test('the access a code carries is what the joiner gets', async () => {
  const { t, owner, ws, vale } = await world();
  const perms = { chat: 'edit', issues: 'comment', docs: 'view', boards: 'none', agents: 'none' } as const;
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: vale, perms });
  const guest = await signIn(t, 'Client');
  await guest.mutation(api.rooms.enter, { code: display });
  const w = await guest.query(api.workspaces.get, { workspaceId: ws });
  expect(w!.projects[0].perms).toEqual(perms);
});

test('dead codes all fail the same way', async () => {
  const { t, owner, ws } = await world();
  const once = await owner.mutation(api.rooms.createCode, { workspaceId: ws, maxUses: 1 });
  const revoked = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  await owner.mutation(api.rooms.revokeCode, { codeId: revoked.id });
  const a = await signIn(t, 'A');
  const b = await signIn(t, 'B');
  await a.mutation(api.rooms.enter, { code: once.display });
  for (const code of [once.display, revoked.display, 'ZZZZ-ZZZZ']) {
    expect(await b.mutation(api.rooms.enter, { code })).toMatchObject({ ok: false, error: expect.stringMatching(/does not open anything/) });
  }
});

test('guessing codes is rate limited', async () => {
  const { t } = await world();
  const x = await signIn(t, 'Guesser');
  // Ten guesses a minute, one back every six seconds: hold the clock still while they are used up.
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (let i = 0; i < 10; i++) {
      expect(await x.mutation(api.rooms.enter, { code: `AAAA-AAA${i}` })).toMatchObject({ ok: false, error: expect.stringMatching(/does not open/) });
    }
    expect(await x.mutation(api.rooms.enter, { code: 'AAAA-AAAB' })).toMatchObject({ ok: false, error: expect.stringMatching(/Too many tries/) });
  } finally {
    vi.useRealTimers();
  }
});

test('admins can narrow access and remove people; the last owner stays', async () => {
  const { t, owner, ws, vale } = await world();
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const p = members.find((m) => m.member.name === 'Priya')!;
  const me = members.find((m) => m.member.name === 'Rohit')!;

  // Take away the workspace grant and give her Vale only.
  await owner.mutation(api.members.setAccess, { memberId: p.member._id, perms: null });
  await owner.mutation(api.members.setAccess, {
    memberId: p.member._id,
    projectId: vale,
    perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' },
  });
  const w = await priya.query(api.workspaces.get, { workspaceId: ws });
  expect(w!.projects.map((x) => x.project._id)).toEqual([vale]);

  await expect(priya.mutation(api.members.setRole, { memberId: p.member._id, role: 'admin' })).rejects.toThrow(/owner or admin/);
  await expect(owner.mutation(api.members.setRole, { memberId: me.member._id, role: 'member' })).rejects.toThrow(/at least one owner/);
  await expect(owner.mutation(api.members.remove, { memberId: me.member._id })).rejects.toThrow(/at least one owner/);

  await owner.mutation(api.members.remove, { memberId: p.member._id });
  expect(await priya.query(api.workspaces.get, { workspaceId: ws })).toBeNull();
});

test('access is granted only in a project of the member’s own workspace', async () => {
  const { t, owner, ws, vale } = await world();
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const p = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'Priya')!;
  // Rohit is an owner here too, so only the project's workspace tells the two apart.
  const elsewhere = await owner.mutation(api.workspaces.create, { name: 'Elsewhere' });
  const theirs = await owner.mutation(api.projects.create, { workspaceId: elsewhere, name: 'Secret' });
  const perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' } as const;
  const grant = async (projectId: typeof vale) =>
    (await t.run((ctx) => ctx.db.query('grants').collect())).find((g) => g.memberId === p.member._id && g.projectId === projectId);

  await expect(owner.mutation(api.members.setAccess, { memberId: p.member._id, projectId: theirs, perms })).rejects.toThrow(/No such project/);
  expect(await grant(theirs)).toBeUndefined();
  // Taking a grant away is allowed whatever it names, so one stored before this check can still go.
  await t.run((ctx) => ctx.db.insert('grants', { workspaceId: ws, memberId: p.member._id, projectId: theirs, perms }));
  expect(await grant(theirs)).toBeDefined();
  await owner.mutation(api.members.setAccess, { memberId: p.member._id, projectId: theirs, perms: null });
  expect(await grant(theirs)).toBeUndefined();
  await owner.mutation(api.members.setAccess, { memberId: p.member._id, projectId: vale, perms });
  expect((await grant(vale))?.perms).toEqual(perms);
});

test('signed-out callers get nothing', async () => {
  const { t, ws } = await world();
  expect(await t.query(api.workspaces.get, { workspaceId: ws })).toBeNull();
  expect(await t.query(api.workspaces.mine, {})).toEqual([]);
  await expect(t.mutation(api.rooms.enter, { code: 'AAAA-AAAA' })).rejects.toThrow(/Sign in/);
});

test('entering a code you already hold does not use it up', async () => {
  const { t, owner, ws, vale } = await world();
  const once = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: vale, maxUses: 1 });
  // The owner re-entering their own code changes nothing.
  await owner.mutation(api.rooms.enter, { code: once.display });
  const guest = await signIn(t, 'Manmeet');
  expect(await guest.mutation(api.rooms.enter, { code: once.display })).toMatchObject({ ok: true });
  // The guest took the one use; a second try is refused as spent.
  expect(await guest.mutation(api.rooms.enter, { code: once.display })).toMatchObject({ ok: false });
});

test('removing a member clears all their grants, so rejoining gets only the new code’s access (SEC-7)', async () => {
  const { t, owner, ws, vale } = await world();
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const priyaId = members.find((m) => m.member.name === 'Priya')!.member._id;

  // 201 project grants: more than one removal batch.
  await t.run(async (ctx: any) => {
    for (let i = 0; i < 201; i++) {
      const projectId = await ctx.db.insert('projects', { workspaceId: ws, name: `Extra ${i}`, key: `X${i}`, color: '#000000', status: 'active', nextIssueNumber: 1, order: 100 + i });
      await ctx.db.insert('grants', { workspaceId: ws, memberId: priyaId, projectId, perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' } });
    }
  });
  const grantsOf = (memberId: any) => t.run(async (ctx: any) => ctx.db.query('grants').withIndex('by_memberId_and_projectId', (q: any) => q.eq('memberId', memberId)).take(500));

  await owner.mutation(api.members.remove, { memberId: priyaId });
  expect(await grantsOf(priyaId)).toHaveLength(0);

  // Back in with a view-only code for Vale: that is all she has.
  const view = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } as const;
  const { display: valeCode } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: vale, perms: view });
  expect(await priya.mutation(api.rooms.enter, { code: valeCode })).toMatchObject({ ok: true });
  const after = await grantsOf(priyaId);
  expect(after).toHaveLength(1);
  expect(after[0]).toMatchObject({ projectId: vale, perms: view });
});

test('a code joins however it was copied: with its dash, spaces, lower case or a typographic dash (KOB-23)', async () => {
  const { t, owner, ws, vale } = await world();
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: vale });
  expect(display).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  const [a, b] = display.split('-');
  const forms = [
    display,
    display.toLowerCase(),
    `${a}${b}`,
    `  ${display}  `,
    `${a} ${b}`,
    `${a} - ${b}`,
    `${a}\u2011${b}`,
    `${a}\u2013${b}`,
    `${a}\u200b-${b}`,
    `${display}\n`,
  ];
  for (const [i, code] of forms.entries()) {
    const joiner = await signIn(t, `Joiner ${i}`);
    expect(await joiner.mutation(api.rooms.enter, { code }), JSON.stringify(code)).toMatchObject({ ok: true, workspaceId: ws, projectId: vale });
  }
  // Each joined once, so the code counted every one of them.
  const [row] = await owner.query(api.rooms.listCodes, { workspaceId: ws });
  expect(row.uses).toBe(forms.length);
});
