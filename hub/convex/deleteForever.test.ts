// Delete forever (KOB-35): who may, the typed name, what the dialog lists, archived channels, the "deleted"
// line for a chat root, moving a project's knowledge before it goes, and the agent tool. The purge itself,
// and that it leaves nothing behind for each root, is tested in purge.test.ts.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { IN_A_RUN } from './deleteForever';
import { MOVED_PER_CALL } from './moveKnowledge';
import { PURGE_BATCH } from './lib/purge';
import { setup, signIn } from '../tests/setup';
import { appModules } from '../server/modules';

async function world() {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const sam = await signIn(t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  const w = await owner.query(api.workspaces.get, { workspaceId: ws });
  const general = w!.channels.find((c) => c.projectId === vale)!._id;
  const settle = () => t.finishAllScheduledFunctions(() => {});
  const gone = async (
    table: 'docs' | 'databases' | 'boards' | 'channels' | 'issues' | 'projects' | 'messages',
    id: string,
  ) => (await t.run((ctx) => ctx.db.get(table as never, id as never))) === null;
  return { t, owner, priya, sam, ws, vale, general, settle, gone };
}

test('whoever made a doc, or an owner or admin, deletes it for good by typing its title', async () => {
  const { owner, priya, sam, ws, vale, settle, gone } = await world();
  const doc = await priya.mutation(api.docs.create, { workspaceId: ws, projectId: vale, title: 'Launch plan' });
  const child = await priya.mutation(api.docs.create, {
    workspaceId: ws,
    projectId: vale,
    parentId: doc,
    title: 'Venues',
  });
  const target = { kind: 'doc' as const, id: doc };

  // The dialog's list: the page beneath it goes too.
  const preview = await priya.query(api.deleteForever.whatGoes, { target });
  expect(preview).toMatchObject({ kind: 'doc', name: 'Launch plan', pages: ['Venues'] });
  expect(preview!.refused).toBeUndefined();
  expect(preview!.goes).toContainEqual({ count: 1, words: 'page' });
  // Someone else with edit access sees why not.
  expect((await sam.query(api.deleteForever.whatGoes, { target }))!.refused).toMatch(/Only whoever made this doc/);
  await expect(sam.mutation(api.deleteForever.remove, { target, confirm: 'Launch plan' })).rejects.toThrow(
    /Only whoever made this doc/,
  );

  await expect(priya.mutation(api.deleteForever.remove, { target, confirm: 'Launch' })).rejects.toThrow(
    /Type Launch plan/,
  );
  expect(await priya.mutation(api.deleteForever.remove, { target, confirm: ' Launch plan ' })).toEqual({ done: true });
  await settle();
  expect(await gone('docs', doc)).toBe(true);
  expect(await gone('docs', child)).toBe(true);
  expect(await priya.query(api.deleteForever.whatGoes, { target })).toBeNull();

  // An owner deletes anyone's.
  const sams = await sam.mutation(api.docs.create, { workspaceId: ws, projectId: vale, title: 'Notes' });
  await owner.mutation(api.deleteForever.remove, { target: { kind: 'doc', id: sams }, confirm: 'Notes' });
  expect(await gone('docs', sams)).toBe(true);
});

test('databases and boards follow the same rule, and nobody outside a folder learns they exist', async () => {
  const { owner, priya, sam, ws, vale, gone } = await world();
  const database = await priya.mutation(api.databases.create, { workspaceId: ws, projectId: vale, name: 'Venues' });
  const board = await priya.mutation(api.boards.create, { workspaceId: ws, projectId: vale, name: 'Launch map' });
  await expect(
    sam.mutation(api.deleteForever.remove, { target: { kind: 'database', id: database }, confirm: 'Venues' }),
  ).rejects.toThrow(/Only whoever made/);
  await priya.mutation(api.deleteForever.remove, { target: { kind: 'database', id: database }, confirm: 'Venues' });
  await priya.mutation(api.deleteForever.remove, { target: { kind: 'board', id: board }, confirm: 'Launch map' });
  expect(await gone('databases', database)).toBe(true);
  expect(await gone('boards', board)).toBe(true);

  // In a folder Sam is not let into, it is simply not there for him.
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const priyaId = members.find((m) => m.member.name === 'Priya')!.member._id;
  const hr = await owner.mutation(api.folders.create, { projectId: vale, name: 'HR' });
  await owner.mutation(api.folders.setAccess, { folderId: hr, members: [priyaId] });
  const hidden = await priya.mutation(api.docs.create, {
    workspaceId: ws,
    projectId: vale,
    folderId: hr,
    title: 'Salaries',
  });
  expect(await sam.query(api.deleteForever.whatGoes, { target: { kind: 'doc', id: hidden } })).toBeNull();
  await expect(
    sam.mutation(api.deleteForever.remove, { target: { kind: 'doc', id: hidden }, confirm: 'Salaries' }),
  ).rejects.toThrow(/No such doc/);
});

test('owners and admins archive, restore and delete channels; an archived one is out of every list and takes no posts', async () => {
  const { owner, priya, ws, vale, general, settle, gone } = await world();
  const chan = await owner.mutation(api.channels.create, { workspaceId: ws, projectId: vale, name: 'venues' });
  await owner.mutation(api.messages.send, { channelId: chan, body: 'Shortlist is in' });
  await expect(priya.mutation(api.channels.setArchived, { channelId: chan, archived: true })).rejects.toThrow(
    /owner or admin/,
  );
  await expect(owner.mutation(api.channels.setArchived, { channelId: general, archived: true })).rejects.toThrow(
    /general/,
  );

  await owner.mutation(api.channels.setArchived, { channelId: chan, archived: true });
  const listed = async () => (await priya.query(api.workspaces.get, { workspaceId: ws }))!.channels.map((c) => c._id);
  expect(await listed()).not.toContain(chan);
  await expect(priya.mutation(api.messages.send, { channelId: chan, body: 'Still here?' })).rejects.toThrow(
    /#venues is archived/,
  );
  expect((await owner.query(api.channels.archived, { workspaceId: ws })).map((c) => c._id)).toEqual([chan]);
  expect(await priya.query(api.channels.archived, { workspaceId: ws })).toEqual([]);
  // Its name is free meanwhile; restoring it while another has the name asks for a rename first.
  const again = await owner.mutation(api.channels.create, { workspaceId: ws, projectId: vale, name: 'venues' });
  await expect(owner.mutation(api.channels.setArchived, { channelId: chan, archived: false })).rejects.toThrow(
    /Rename one of them first/,
  );
  await owner.mutation(api.channels.update, { channelId: again, name: 'venues-2' });
  await owner.mutation(api.channels.setArchived, { channelId: chan, archived: false });
  expect(await listed()).toContain(chan);

  await owner.mutation(api.channels.update, { channelId: chan, name: 'places' });

  // Delete forever: owners and admins only, never general, and the name is typed with its #.
  await expect(
    owner.mutation(api.deleteForever.remove, { target: { kind: 'channel', id: general }, confirm: '#general' }),
  ).rejects.toThrow(/general/);
  await expect(owner.mutation(api.channels.remove, { channelId: chan, confirm: 'places' })).rejects.toThrow(
    /Type #places/,
  );
  await owner.mutation(api.channels.remove, { channelId: chan, confirm: '#places' });
  await settle();
  expect(await gone('channels', chan)).toBe(true);
});

test('a deleted chat root keeps its "deleted" line only while it has replies', async () => {
  const { owner, priya, general, gone } = await world();
  const root = await priya.mutation(api.messages.send, { channelId: general, body: 'Who has the keys?' });
  const reply = await owner.mutation(api.messages.send, { channelId: general, body: 'I do', parentId: root });
  await priya.mutation(api.messages.remove, { id: root });
  expect((await owner.query(api.messages.thread, { rootId: root }))!.root.message.body).toMatch(/deleted/);
  // The last reply goes, and the empty line goes with it.
  await owner.mutation(api.messages.remove, { id: reply });
  expect(await gone('messages', reply)).toBe(true);
  expect(await gone('messages', root)).toBe(true);
  // A root nobody answered goes at once.
  const lone = await priya.mutation(api.messages.send, { channelId: general, body: 'Typo' });
  await priya.mutation(api.messages.remove, { id: lone });
  expect(await gone('messages', lone)).toBe(true);
});

test('an issue is deleted for good by its key', async () => {
  const { owner, priya, sam, vale, gone } = await world();
  const issue = await priya.mutation(api.issues.create, { projectId: vale, title: 'Book the hall' });
  const target = { kind: 'issue' as const, id: issue.id };
  const preview = (await priya.query(api.deleteForever.whatGoes, { target }))!;
  expect(preview.name).toBe(issue.key);
  // Deleting an issue leaves its sub-issues as issues of their own (leaveFamily), and the question says so.
  expect(preview.stays).toEqual([
    'Chat messages about it stay in their channels.',
    'Any sub-issues stay as issues of their own.',
  ]);
  await expect(sam.mutation(api.deleteForever.remove, { target, confirm: issue.key })).rejects.toThrow(
    /Only whoever made this issue/,
  );
  await expect(priya.mutation(api.deleteForever.remove, { target, confirm: 'Book the hall' })).rejects.toThrow(/Type /);
  await owner.mutation(api.deleteForever.remove, { target, confirm: issue.key });
  expect(await gone('issues', issue.id)).toBe(true);
});

test('a project is deleted only once archived, and can first send its docs, databases and boards elsewhere', async () => {
  const { t, owner, priya, ws, vale, settle, gone } = await world();
  const target = { kind: 'project' as const, id: vale };
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const priyaId = members.find((m) => m.member.name === 'Priya')!.member._id;
  const hr = await owner.mutation(api.folders.create, { projectId: vale, name: 'HR' });
  const pay = await owner.mutation(api.folders.create, { projectId: vale, parentId: hr, name: 'Pay' });
  await owner.mutation(api.folders.setAccess, { folderId: pay, members: [priyaId] });
  const plan = await owner.mutation(api.docs.create, { workspaceId: ws, projectId: vale, title: 'Plan' });
  const sub = await owner.mutation(api.docs.create, {
    workspaceId: ws,
    projectId: vale,
    parentId: plan,
    title: 'Sub-plan',
  });
  const salaries = await owner.mutation(api.docs.create, {
    workspaceId: ws,
    projectId: vale,
    folderId: pay,
    title: 'Salaries',
  });
  const database = await owner.mutation(api.databases.create, {
    workspaceId: ws,
    projectId: vale,
    folderId: hr,
    name: 'People',
  });
  const board = await owner.mutation(api.boards.create, { workspaceId: ws, projectId: vale, name: 'Map' });
  const issue = await owner.mutation(api.issues.create, { projectId: vale, title: 'Goes with it' });

  await expect(priya.mutation(api.deleteForever.remove, { target, confirm: 'Vale' })).rejects.toThrow(/owner or admin/);
  await expect(owner.mutation(api.deleteForever.remove, { target, confirm: 'Vale' })).rejects.toThrow(
    /Archive the project first/,
  );
  const ridge = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ridge' });
  await expect(owner.mutation(api.moveKnowledge.start, { projectId: vale, to: ridge })).rejects.toThrow(
    /Archive the project first/,
  );
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  await expect(priya.mutation(api.moveKnowledge.start, { projectId: vale, to: ridge })).rejects.toThrow(
    /owner or admin/,
  );

  expect(await owner.mutation(api.moveKnowledge.start, { projectId: vale, to: ridge })).toEqual({ done: true });
  const row = <T extends 'docs' | 'databases' | 'boards'>(table: T, id: Id<T>) =>
    t.run((ctx) => ctx.db.get(table, id as never)) as Promise<any>;
  for (const id of [plan, sub, salaries]) expect((await row('docs', id)).projectId).toBe(ridge);
  // The folders came too, under one named after the old project, and Pay still lets in only Priya.
  const folders = await t.run((ctx) =>
    ctx.db
      .query('folders')
      .withIndex('by_workspaceId_and_projectId_and_order', (q) => q.eq('workspaceId', ws).eq('projectId', ridge))
      .collect(),
  );
  const top = folders.find((f) => f.name === 'Vale' && !f.parentId)!;
  const newHr = folders.find((f) => f.name === 'HR')!;
  const newPay = folders.find((f) => f.name === 'Pay')!;
  expect(newHr.parentId).toBe(top._id);
  expect(newPay.parentId).toBe(newHr._id);
  expect(newPay.restrictedTo).toEqual([priyaId]);
  expect((await row('docs', salaries)).folderId).toBe(newPay._id);
  expect((await row('docs', plan)).folderId).toBe(top._id);
  const moved = await row('docs', sub);
  expect([moved.parentId, moved.folderId]).toEqual([plan, undefined]);
  expect(await row('databases', database)).toMatchObject({ projectId: ridge, folderId: newHr._id });
  expect(await row('boards', board)).toMatchObject({ projectId: ridge, folderId: top._id });
  // Priya still reaches Salaries where it is now.
  expect(await priya.query(api.deleteForever.whatGoes, { target: { kind: 'doc', id: salaries } })).not.toBeNull();

  // Now it goes, with its issues, and what moved stays.
  expect((await owner.query(api.deleteForever.whatGoes, { target }))!.goes).toContainEqual({
    count: 1,
    words: 'issue',
  });
  await owner.mutation(api.deleteForever.remove, { target, confirm: 'Vale' });
  await settle();
  expect(await gone('projects', vale)).toBe(true);
  expect(await gone('issues', issue.id)).toBe(true);
  expect(await gone('docs', salaries)).toBe(false);
  expect(await gone('databases', database)).toBe(false);
});

test('a project cannot be deleted while its knowledge is still moving, and the move carries on in batches', async () => {
  const { t, owner, ws, vale, settle } = await world();
  await t.run(async (ctx) => {
    const me = (await ctx.db.query('members').collect()).find((m) => m.name === 'Rohit')!._id;
    for (let i = 0; i < MOVED_PER_CALL + 5; i++)
      await ctx.db.insert('docs', {
        workspaceId: ws,
        projectId: vale,
        title: `Page ${i}`,
        markdown: '',
        archived: false,
        createdBy: me,
        updatedAt: 0,
        updatedBy: me,
      });
  });
  const ridge = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ridge' });
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  await owner.run(async (ctx) => {
    expect(await ctx.runMutation(api.moveKnowledge.start, { projectId: vale, to: ridge })).toEqual({ done: false });
    await expect(
      ctx.runMutation(api.deleteForever.remove, { target: { kind: 'project', id: vale }, confirm: 'Vale' }),
    ).rejects.toThrow(/still moving/);
  });
  await settle();
  const left = await t.run((ctx) =>
    ctx.db
      .query('docs')
      .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', ws).eq('projectId', vale))
      .take(1),
  );
  expect(left).toEqual([]);
  await owner.mutation(api.deleteForever.remove, { target: { kind: 'project', id: vale }, confirm: 'Vale' });
}, 120_000);

test('an agent deletes a doc, database or board for good with the MCP tool, but never from a run', async () => {
  const { t, owner, ws, vale } = await world();
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const call = (action: string, args: Record<string, unknown>, agent = 'codex@mac') =>
    t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  await call('checkin', {});
  const doc = await owner.mutation(api.docs.create, { workspaceId: ws, projectId: vale, title: 'Old notes' });
  await expect(call('delete_forever', { kind: 'doc', id: doc, confirm: 'Old' })).rejects.toThrow(/Type Old notes/);
  await expect(call('delete_forever', { kind: 'issue', id: doc, confirm: 'Old notes' })).rejects.toThrow(
    /No such issue/,
  );
  expect(await call('delete_forever', { kind: 'doc', id: doc, confirm: 'Old notes' })).toEqual({
    ok: true,
    done: true,
  });

  // Inside a run, with the run's own token, it is refused.
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const codex = members.find((m) => m.member.name === 'codex@mac')!.member._id;
  const runId = await owner.action(api.runs.start, { agentId: codex, prompt: 'Tidy up' });
  const claimed = await call('run_claim', { id: runId, device: 'mac', runner: 'r1', hold: true, levels: true });
  const board = await owner.mutation(api.boards.create, { workspaceId: ws, projectId: vale, name: 'Scratch' });
  const r = await t.fetch('/api/agent', {
    method: 'POST',
    headers: { 'authorization': `Bearer ${claimed.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'delete_forever', args: { kind: 'board', id: board, confirm: 'Scratch' } }),
  });
  expect(((await r.json()) as { error?: { message: string } }).error?.message).toBe(IN_A_RUN);
  expect(await t.run((ctx) => ctx.db.get('boards', board))).not.toBeNull();
  // Nor its own chat message, which would go for good too.
  const inRun = async (action: string, args: Record<string, unknown>) =>
    (await (
      await t.fetch('/api/agent', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${claimed.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action, args }),
      })
    ).json()) as { result?: { id: Id<'messages'> }; error?: { message: string } };
  const posted = (await inRun('post', { project: 'Vale', text: 'Working on it' })).result!.id;
  expect((await inRun('delete_message', { id: posted })).error?.message).toBe(IN_A_RUN);
  expect(await t.run((ctx) => ctx.db.get('messages', posted))).not.toBeNull();
});

test('nobody who may not delete a project is told what it holds, so a folder that shuts them out stays shut (KOB-35)', async () => {
  const { t, owner, ws, vale } = await world();
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: vale });
  const guest = await signIn(t, 'Guest');
  await guest.mutation(api.rooms.enter, { code: display });
  const folder = await owner.mutation(api.folders.create, { projectId: vale, name: 'Private' });
  await owner.mutation(api.folders.setAccess, { folderId: folder, members: [] });
  const secret = await owner.mutation(api.docs.create, {
    workspaceId: ws,
    projectId: vale,
    folderId: folder,
    title: 'Acquisition',
  });
  expect(await guest.query(api.docs.get, { docId: secret })).toBeNull();
  const target = { kind: 'project' as const, id: vale };
  expect(await guest.query(api.deleteForever.whatGoes, { target })).toEqual({
    kind: 'project',
    name: 'Vale',
    refused: expect.stringMatching(/owner or admin/),
    goes: [],
    files: 0,
    more: false,
    pages: [],
    stays: [],
  });
  // An owner, who sees every folder, is told once the project can go.
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  expect((await owner.query(api.deleteForever.whatGoes, { target }))!.pages).toContain('Acquisition');
});

/** A project with more docs than one call moves, so a move or a purge of it takes more than one call. */
/** Deletes Vale for good with its next batch failing, as a batch can, so the deletion stops part way and the project
 *  stays, marked as being deleted. */
async function deleteStoppingPartWay(
  owner: Awaited<ReturnType<typeof world>>['owner'],
  vale: Id<'projects'>,
  settle: () => Promise<void>,
) {
  const real = appModules.deletions;
  appModules.deletions = async () => {
    const module = (await real()) as typeof import('./deletions');
    const step = new Proxy(module.step, {
      get: (to, key) =>
        key === '_handler'
          ? () => {
              throw new Error('A batch that failed');
            }
          : Reflect.get(to, key),
    });
    return { ...module, step };
  };
  try {
    expect(
      await owner.mutation(api.deleteForever.remove, { target: { kind: 'project', id: vale }, confirm: 'Vale' }),
    ).toEqual({
      done: false,
    });
    await settle();
  } finally {
    appModules.deletions = real;
  }
}

async function crowded(
  t: Awaited<ReturnType<typeof world>>['t'],
  ws: Id<'workspaces'>,
  projectId: Id<'projects'>,
  n = MOVED_PER_CALL + 5,
) {
  await t.run(async (ctx) => {
    const me = (await ctx.db.query('members').collect()).find((m) => m.name === 'Rohit')!._id;
    for (let i = 0; i < n; i++)
      await ctx.db.insert('docs', {
        workspaceId: ws,
        projectId,
        title: `Page ${i}`,
        markdown: '',
        archived: false,
        createdBy: me,
        updatedAt: 0,
        updatedBy: me,
      });
  });
}

test('while a move goes on, neither project’s folders change, and what moves never lands in a wider folder (KOB-35)', async () => {
  const { t, owner, priya, ws, vale, settle } = await world();
  const ridge = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ridge' });
  const priyaId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'Priya')!
    .member._id;
  const kept = await owner.mutation(api.folders.create, { projectId: vale, name: 'Board only' });
  await owner.mutation(api.folders.setAccess, { folderId: kept, members: [] });
  await crowded(t, ws, vale);
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  // In one transaction, so the next batch waits until it ends.
  const { minutes, late } = await owner.run(async (ctx) => {
    expect(await ctx.runMutation(api.moveKnowledge.start, { projectId: vale, to: ridge })).toEqual({ done: false });
    const settled = /moving between projects here/;
    await expect(ctx.runMutation(api.folders.create, { projectId: vale, name: 'Late' })).rejects.toThrow(settled);
    await expect(ctx.runMutation(api.folders.setAccess, { folderId: kept, members: null })).rejects.toThrow(settled);
    const moving = (await ctx.db.get('projects', vale))!.moving!;
    await expect(ctx.runMutation(api.folders.remove, { folderId: moving.top })).rejects.toThrow(settled);
    await expect(ctx.runMutation(api.folders.create, { projectId: ridge, name: 'Late' })).rejects.toThrow(settled);

    // Should a copy go anyway, or a folder appear with none, the next batch copies it as it is now.
    const [still] = await ctx.db
      .query('docs')
      .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', ws).eq('projectId', vale))
      .take(1);
    await ctx.db.patch('docs', still._id, { folderId: kept });
    await ctx.db.delete('folders', moving.folders.find((f) => f.from === kept)!.to);
    await ctx.db.delete('folders', moving.top);
    const folderId = await ctx.db.insert('folders', {
      workspaceId: ws,
      projectId: vale,
      name: 'Late',
      order: 9,
      restrictedTo: [priyaId],
    });
    const { createdBy, updatedBy } = still;
    const late = await ctx.db.insert('docs', {
      workspaceId: ws,
      projectId: vale,
      folderId,
      title: 'Late page',
      markdown: '',
      archived: false,
      createdBy,
      updatedBy,
      updatedAt: 0,
    });
    return { minutes: still._id, late };
  });
  await settle();
  const sam = await signIn(t, 'Sam');
  for (const id of [minutes, late]) {
    const doc = (await t.run((ctx) => ctx.db.get('docs', id)))!;
    expect(doc.projectId).toBe(ridge);
    expect(await t.run((ctx) => ctx.db.get('folders', doc.folderId!))).toMatchObject({ projectId: ridge });
    expect(await sam.query(api.docs.get, { docId: id })).toBeNull();
  }
  expect(await priya.query(api.docs.get, { docId: minutes })).toBeNull();
  expect(await priya.query(api.docs.get, { docId: late })).not.toBeNull();
  // The rest are at the top again, in the folder made in place of the one that went.
  const top = (await t.run((ctx) => ctx.db.query('folders').collect())).find(
    (f) => f.projectId === ridge && !f.parentId,
  )!;
  expect([top.name, top.restrictedTo]).toEqual(['Vale', undefined]);
  // Once there, folders change again.
  await owner.mutation(api.folders.create, { projectId: ridge, name: 'Later' });
}, 120_000);

test('a project being deleted for good is not restored, moved into or deleted again (KOB-35)', async () => {
  const { t, owner, ws, vale, settle, gone } = await world();
  const ridge = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ridge' });
  await crowded(t, ws, vale, PURGE_BATCH);
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  const target = { kind: 'project' as const, id: vale };
  await owner.mutation(api.projects.update, { projectId: ridge, status: 'archived' });
  await owner.run(async (ctx) => {
    expect(await ctx.runMutation(api.deleteForever.remove, { target, confirm: 'Vale' })).toEqual({ done: false });
    await expect(ctx.runMutation(api.projects.update, { projectId: vale, status: 'active' })).rejects.toThrow(
      /being deleted/,
    );
    await expect(ctx.runMutation(api.deleteForever.remove, { target, confirm: 'Vale' })).rejects.toThrow(
      /being deleted/,
    );
    await expect(ctx.runMutation(api.moveKnowledge.start, { projectId: ridge, to: vale })).rejects.toThrow(
      /not archived/,
    );
  });
  await settle();
  expect(await gone('projects', vale)).toBe(true);
}, 120_000);

test('an archived channel is out of search, and its messages can be deleted but not changed (KOB-35)', async () => {
  const { owner, priya, ws, vale } = await world();
  const chan = await owner.mutation(api.channels.create, { workspaceId: ws, projectId: vale, name: 'old-room' });
  const said = await owner.mutation(api.messages.send, { channelId: chan, body: 'Secretword shortlist' });
  const asked = await owner.mutation(api.messages.send, { channelId: chan, body: 'Who has the Secretword?' });
  expect((await priya.query(api.search.all, { workspaceId: ws, q: 'Secretword' })).length).toBe(2);
  await owner.mutation(api.channels.setArchived, { channelId: chan, archived: true });
  expect(await priya.query(api.search.all, { workspaceId: ws, q: 'Secretword' })).toEqual([]);
  expect((await priya.query(api.messages.channel, { channelId: chan }))!.canPost).toBe(false);
  const priyaId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'Priya')!
    .member._id;
  await expect(owner.mutation(api.messages.edit, { id: said, body: `Secretword <@${priyaId}>` })).rejects.toThrow(
    /#old-room is archived/,
  );
  await expect(owner.mutation(api.messages.resolve, { id: asked, resolved: true })).rejects.toThrow(
    /#old-room is archived/,
  );
  expect(await priya.query(api.inbox.list, { workspaceId: ws })).toEqual([]);
  await owner.mutation(api.messages.remove, { id: said });
});

test('a deleted root goes once its last reply has, however that reply went (KOB-35)', async () => {
  const { t, owner, priya, ws, general, settle, gone } = await world();
  // A root deleted before deletedAt existed is known by its words.
  const legacy = await priya.mutation(api.messages.send, { channelId: general, body: 'Old question' });
  const answer = await owner.mutation(api.messages.send, { channelId: general, body: 'Old answer', parentId: legacy });
  await t.run((ctx) => ctx.db.patch('messages', legacy, { body: '_This message was deleted._', editedAt: 1 }));
  await owner.mutation(api.messages.remove, { id: answer });
  expect(await gone('messages', legacy)).toBe(true);

  // A reply that takes more than one call to go: its root goes when it does.
  const root = await priya.mutation(api.messages.send, { channelId: general, body: 'Root' });
  const reply = await owner.mutation(api.messages.send, { channelId: general, body: 'Reply', parentId: root });
  await priya.mutation(api.messages.remove, { id: root });
  await t.run(async (ctx) => {
    const actorId = (await ctx.db.query('members').collect()).find((m) => m.name === 'Rohit')!._id;
    for (let i = 0; i < PURGE_BATCH; i++) {
      const recipientId = await ctx.db.insert('members', {
        workspaceId: ws,
        kind: 'human',
        name: `Reader ${i}`,
        role: 'member',
      });
      await ctx.db.insert('notifications', {
        workspaceId: ws,
        recipientId,
        kind: 'reply',
        messageId: reply,
        channelId: general,
        actorId,
        title: 'A reply',
      });
    }
  });
  await owner.mutation(api.messages.remove, { id: reply });
  await settle();
  expect(await gone('messages', reply)).toBe(true);
  expect(await gone('messages', root)).toBe(true);
}, 120_000);

test('a move into a project is marked on it, so it is neither deleted nor refiled until the move ends (KOB-35)', async () => {
  const { t, owner, ws, vale, settle } = await world();
  const ridge = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Ridge' });
  const priyaId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'Priya')!
    .member._id;
  const shut = await owner.mutation(api.folders.create, { projectId: vale, name: 'Board only' });
  await owner.mutation(api.folders.setAccess, { folderId: shut, members: [] });
  await crowded(t, ws, vale);
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  await owner.run(async (ctx) => {
    expect(await ctx.runMutation(api.moveKnowledge.start, { projectId: vale, to: ridge })).toEqual({ done: false });
    expect((await ctx.db.get('projects', ridge))!.movingIn).toBe(vale);
    // However many projects the workspace has, the destination knows.
    await ctx.runMutation(api.projects.update, { projectId: ridge, status: 'archived' });
    await expect(
      ctx.runMutation(api.deleteForever.remove, { target: { kind: 'project', id: ridge }, confirm: 'Ridge' }),
    ).rejects.toThrow(/moving into this project/);
    // Letting someone into a copied folder by sharing a mention changes that folder, so it waits too.
    const copy = (await ctx.db.get('projects', vale))!.moving!.folders.find((f) => f.from === shut)!.to;
    const room = await ctx.runMutation(api.channels.create, {
      workspaceId: ws,
      projectId: ridge,
      folderId: copy,
      name: 'board',
    });
    const said = await ctx.runMutation(api.messages.send, { channelId: room, body: `Over to <@${priyaId}>` });
    await expect(ctx.runMutation(api.messages.shareMention, { messageId: said, memberId: priyaId })).rejects.toThrow(
      /moving between projects here/,
    );
  });
  await settle();
  expect((await t.run((ctx) => ctx.db.get('projects', ridge)))!.movingIn).toBeUndefined();
}, 120_000);

test('a project’s preview lists its what changed? links to owners and admins only, and none of their secrets (KOB-35)', async () => {
  const { t, owner, priya, vale } = await world();
  const target = { kind: 'project' as const, id: vale };
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  await t.run((ctx) =>
    ctx.db.patch('projects', vale, {
      whatChanged: [
        {
          origin: 'https://changes.example',
          productId: 'p1',
          credential: 'sealed-secret',
          tokenId: 't1',
          name: 'Vale app',
        },
      ],
    }),
  );
  const seen = await owner.query(api.deleteForever.whatGoes, { target });
  expect(seen).toMatchObject({ deleting: false, links: [{ productId: 'p1', name: 'Vale app', slug: null }] });
  expect(seen!.refused).toMatch(/Unlink/);
  expect(JSON.stringify(seen)).not.toMatch(/sealed-secret|t1|changes\.example/);
  const refused = await priya.query(api.deleteForever.whatGoes, { target });
  expect(refused!.refused).toMatch(/Only an owner or admin/);
  expect(refused!.links).toBeUndefined();
  expect(refused!.deleting).toBeUndefined();
});

test('a project being deleted is closed: nothing is read from, added to or linked in it (KOB-35)', async () => {
  const { t, owner, priya, ws, vale } = await world();
  await crowded(t, ws, vale, PURGE_BATCH);
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  await owner.run(async (ctx) => {
    const target = { kind: 'project' as const, id: vale };
    expect(await ctx.runMutation(api.deleteForever.remove, { target, confirm: 'Vale' })).toEqual({ done: false });
    await expect(
      ctx.runMutation(api.docs.create, { workspaceId: ws, projectId: vale, title: 'Late' }),
    ).rejects.toThrow();
    await expect(ctx.runMutation(api.issues.create, { projectId: vale, title: 'Late' })).rejects.toThrow();
    await expect(
      ctx.runMutation(api.channels.create, { workspaceId: ws, projectId: vale, name: 'late' }),
    ).rejects.toThrow();
    await expect(ctx.runQuery(api.whatChanged.status, { projectId: vale })).rejects.toThrow(/No such project/);
    // The dialog's preview says so instead of failing, so a page open on it stays up (KOB-35).
    expect(await ctx.runQuery(api.deleteForever.whatGoes, { target })).toMatchObject({ deleting: true, links: [] });
    const w = await ctx.runQuery(api.workspaces.get, { workspaceId: ws });
    expect(w!.projects.find((p) => p.project._id === vale)!.perms.docs).toBe('none');
  });
  expect(await priya.query(api.docs.list, { workspaceId: ws, projectId: vale })).toBeNull();
}, 120_000);

test('a project being deleted takes no run, even one asked for by its channel alone (KOB-35)', async () => {
  const { t, owner, ws, vale, general, settle, gone } = await world();
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'Laptop' });
  const agent = 'claude-code@laptop';
  await t.mutation(internal.agentApi.call, { tokenHash: await sha256(key), agent, action: 'checkin', args: {} });
  const agentId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === agent)!
    .member._id;
  // Enough beneath #general that it outlasts the first batch.
  await t.run(async (ctx) => {
    const me = (await ctx.db.query('members').collect()).find((m) => m.name === 'Rohit')!._id;
    for (let i = 0; i < PURGE_BATCH + 1; i++)
      await ctx.db.insert('notifications', {
        workspaceId: ws,
        recipientId: me,
        kind: 'mention',
        channelId: general,
        title: `Note ${i}`,
      });
  });
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  const target = { kind: 'project' as const, id: vale };
  await deleteStoppingPartWay(owner, vale, settle);
  expect(await gone('channels', general)).toBe(false);
  await expect(
    owner.action(api.runs.start, { agentId, channelId: general, prompt: 'Sum up the channel' }),
  ).rejects.toThrow(/No such project/);
  await owner.mutation(api.deleteForever.remove, { target, confirm: 'Vale' });
  await settle();
  expect(await gone('projects', vale)).toBe(true);
}, 120_000);

test('a finished run asked for from a channel alone, and a database, show nothing once their project is being deleted (KOB-35)', async () => {
  const { t, owner, ws, vale, general, settle, gone } = await world();
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'Laptop' });
  const tokenHash = await sha256(key);
  const agent = 'claude-code@laptop';
  const call = (action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent, action, args });
  await call('checkin');
  const agentId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === agent)!
    .member._id;
  const runId = await owner.action(api.runs.start, { agentId, channelId: general, prompt: 'Sum up the channel' });
  expect(await call('run_claim', { id: runId, device: 'laptop', runner: 'r1', hold: true, levels: true })).toMatchObject({
    won: true,
  });
  await call('run_update', { id: runId, status: 'done', tail: 'What the channel said' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId: ws,
    projectId: vale,
    name: 'Suppliers',
  });
  // Enough beneath #general that it, and the run filed in it, outlast the first batch.
  await t.run(async (ctx) => {
    const me = (await ctx.db.query('members').collect()).find((m) => m.name === 'Rohit')!._id;
    for (let i = 0; i < PURGE_BATCH + 1; i++)
      await ctx.db.insert('notifications', {
        workspaceId: ws,
        recipientId: me,
        kind: 'mention',
        channelId: general,
        title: `Note ${i}`,
      });
  });
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  await deleteStoppingPartWay(owner, vale, settle);
  expect(await gone('runs' as never, runId)).toBe(false);
  expect((await owner.query(api.runs.list, { workspaceId: ws })).some((r) => r.run._id === runId)).toBe(false);
  expect(((await call('runs')) as { id: string }[]).some((r) => r.id === runId)).toBe(false);
  const exported = await owner.query(api.exports.page, { workspaceId: ws, table: 'runs', cursor: null });
  expect(exported.rows.some((r: { _id: string }) => r._id === runId)).toBe(false);
  if (!(await gone('databases', databaseId)))
    await expect(owner.query(api.databases.open, { databaseId })).rejects.toThrow(/No such database/);
}, 120_000);

test('a mention in a channel that is then archived leaves the inbox and the unread count (KOB-35)', async () => {
  const { owner, priya, ws, vale } = await world();
  const chan = await owner.mutation(api.channels.create, { workspaceId: ws, projectId: vale, name: 'old-room' });
  const priyaId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'Priya')!
    .member._id;
  await owner.mutation(api.messages.send, { channelId: chan, body: `Over to <@${priyaId}>` });
  expect(await priya.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(1);
  await owner.mutation(api.channels.setArchived, { channelId: chan, archived: true });
  expect(await priya.query(api.inbox.list, { workspaceId: ws })).toEqual([]);
  expect(await priya.query(api.inbox.unreadCount, { workspaceId: ws })).toBe(0);
});

test('a project deletion whose next batch failed carries on when asked again, and stays closed meanwhile (KOB-35)', async () => {
  const { t, owner, ws, vale, settle, gone } = await world();
  await crowded(t, ws, vale, PURGE_BATCH);
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  const target = { kind: 'project' as const, id: vale };
  // The real scheduler runs the next batch, which fails once.
  await deleteStoppingPartWay(owner, vale, settle);
  expect(await gone('projects', vale)).toBe(false);
  await expect(owner.mutation(api.projects.update, { projectId: vale, status: 'active' })).rejects.toThrow(
    /being deleted/,
  );
  // Asking again counts what is left and carries on.
  expect((await owner.query(api.deleteForever.whatGoes, { target }))!.refused).toBeUndefined();
  await owner.mutation(api.deleteForever.remove, { target, confirm: 'Vale' });
  await settle();
  expect(await gone('projects', vale)).toBe(true);
}, 120_000);

test.each(['doc', 'database'] as const)('an unfinished %s purge blocks use and another delete, then resumes the same log', async (kind) => {
  const { owner, ws, vale } = await world();
  const name = 'Going away';
  const target = kind === 'doc'
    ? { kind, id: await owner.mutation(api.docs.create, { workspaceId: ws, projectId: vale, title: name }) }
    : { kind, id: await owner.mutation(api.databases.create, { workspaceId: ws, projectId: vale, name }) };
  const child = target.kind === 'doc'
    ? await owner.mutation(api.docs.create, { workspaceId: ws, projectId: vale, parentId: target.id, title: 'Child' })
    : undefined;
  const request = { target, confirm: name };
  const { deletionId, next } = await owner.run(async (ctx) => {
    const deletionId = await ctx.db.insert('deletions', {
      kind, rootId: target.id, workspaceId: ws, startedAt: Date.now(), rows: 7, files: 0, bytes: 0,
    });
    const next = await ctx.scheduler.runAfter(60_000, internal.deletions.step, { deletionId });
    await ctx.db.patch('deletions', deletionId, { next });
    await expect(ctx.runMutation(api.deleteForever.remove, request)).rejects.toThrow(/being deleted for good already/);
    if (target.kind === 'doc') {
      expect(await ctx.runQuery(api.docs.get, { docId: target.id })).toBeNull();
      expect(await ctx.runQuery(api.docs.get, { docId: child! })).toBeNull();
      await expect(ctx.runMutation(api.docs.create, { workspaceId: ws, projectId: vale, parentId: child!, title: 'Late' }))
        .rejects.toThrow(/No such page/);
    } else {
      await expect(ctx.runQuery(api.databases.open, { databaseId: target.id })).rejects.toThrow(/No such database/);
      await expect(ctx.runMutation(api.databases.rowsAdd, { databaseId: target.id, rows: [{ title: 'Late' }] }))
        .rejects.toThrow(/No such database/);
    }
    return { deletionId, next };
  });
  await owner.run((ctx) => ctx.scheduler.cancel(next));
  expect(await owner.mutation(api.deleteForever.remove, request)).toEqual({ done: true });
  expect(await owner.run((ctx) => ctx.db.get('deletions', deletionId))).toMatchObject({ finishedAt: expect.any(Number) });
});

test('an editor who did not create the page gets the same refusal during its purge', async () => {
  const { t, priya, sam, ws, vale } = await world();
  const doc = await priya.mutation(api.docs.create, { workspaceId: ws, projectId: vale, title: 'Launch plan' });
  const target = { kind: 'doc' as const, id: doc };
  const remove = () => sam.mutation(api.deleteForever.remove, { target, confirm: 'Launch plan' });
  await expect(remove()).rejects.toThrow('Only whoever made this doc');
  await t.run(async (ctx) => {
    const log = await ctx.db.insert('deletions', { kind: 'doc', rootId: doc, workspaceId: ws,
      startedAt: Date.now(), rows: 0, files: 0, bytes: 0 });
    const next = await ctx.scheduler.runAfter(60_000, internal.deletions.step, { deletionId: log });
    await ctx.db.patch('deletions', log, { next });
  });
  await expect(remove()).rejects.toThrow('Only whoever made this doc');
});

test('the purge sweep recovers a hidden database and fences duplicate logs and steps', async () => {
  const { t, owner, ws, vale, gone, settle } = await world();
  const database = await owner.mutation(api.databases.create, { workspaceId: ws, projectId: vale, name: 'Venues' });
  const { older, earlier, current, stale, failed } = await t.run(async (ctx) => {
    const props = { kind: 'database' as const, rootId: database, workspaceId: ws, startedAt: Date.now(), files: 0, bytes: 0 };
    const older = await ctx.db.insert('deletions', { ...props, rows: 2 });
    const earlier = await ctx.scheduler.runAfter(60_000, internal.deletions.step, { deletionId: older });
    await ctx.db.patch('deletions', older, { next: earlier });
    const current = await ctx.db.insert('deletions', { ...props, rows: 3 });
    const stale = await ctx.scheduler.runAfter(60_000, internal.deletions.step, { deletionId: current });
    const failed = await ctx.scheduler.runAfter(60_000, internal.deletions.step, { deletionId: current });
    await ctx.db.patch('deletions', current, { next: failed });
    return { older, earlier, current, stale, failed };
  });
  await t.run((ctx) => ctx.scheduler.cancel(failed));
  const { pathOf, runMutation } = await import('../server/engine/runtime');
  for (const [deletionId, scheduledFunctionId] of [[older, earlier], [current, stale]] as const) {
    expect(await t.withEngine((predecessor) => {
      predecessor.scheduledFunctionId = scheduledFunctionId;
      return runMutation(predecessor, pathOf(internal.deletions.step), { deletionId });
    }))
      .toMatchObject({ removed: { rows: 0, files: 0, bytes: 0 } });
  }
  expect(await gone('databases', database)).toBe(false);
  await expect(owner.query(api.databases.get, { databaseId: database })).rejects.toThrow('No such database');
  await t.mutation(internal.deletions.sweep, {});
  await settle();
  expect(await gone('databases', database)).toBe(true);
  expect(await t.run((ctx) => ctx.db.get('deletions', older))).toMatchObject({ rows: 0, supersededBy: current, finishedAt: expect.any(Number) });
  expect(await t.run((ctx) => ctx.db.get('deletions', current))).toMatchObject({ rows: 7, finishedAt: expect.any(Number) });
});
