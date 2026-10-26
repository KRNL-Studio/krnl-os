// Delete forever (KOB-35): who may, the typed name, what the dialog lists, archived channels, the "deleted"
// line for a chat root, moving a project's knowledge before it goes, and the agent tool. The purge itself,
// and that it leaves nothing behind for each root, is tested in purge.test.ts.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { IN_A_RUN } from './deleteForever';
import { MOVED_PER_CALL } from './moveKnowledge';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup();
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
  expect((await priya.query(api.deleteForever.whatGoes, { target }))!.name).toBe(issue.key);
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
  expect(await owner.mutation(api.moveKnowledge.start, { projectId: vale, to: ridge })).toEqual({ done: false });
  await expect(
    owner.mutation(api.deleteForever.remove, { target: { kind: 'project', id: vale }, confirm: 'Vale' }),
  ).rejects.toThrow(/still moving/);
  await settle();
  const left = await t.run((ctx) =>
    ctx.db
      .query('docs')
      .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', ws).eq('projectId', vale))
      .take(1),
  );
  expect(left).toEqual([]);
  await owner.mutation(api.deleteForever.remove, { target: { kind: 'project', id: vale }, confirm: 'Vale' });
});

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
    /doc, database or board/,
  );
  expect(await call('delete_forever', { kind: 'doc', id: doc, confirm: 'Old notes' })).toEqual({
    ok: true,
    done: true,
  });

  // Inside a run, with the run's own token, it is refused.
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const codex = members.find((m) => m.member.name === 'codex@mac')!.member._id;
  const runId = await owner.action(api.runs.start, { agentId: codex, prompt: 'Tidy up' });
  const claimed = await call('run_claim', { id: runId, device: 'mac', runner: 'r1', hold: true });
  const board = await owner.mutation(api.boards.create, { workspaceId: ws, projectId: vale, name: 'Scratch' });
  const r = await t.fetch('/api/agent', {
    method: 'POST',
    headers: { 'authorization': `Bearer ${claimed.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'delete_forever', args: { kind: 'board', id: board, confirm: 'Scratch' } }),
  });
  expect(((await r.json()) as { error?: { message: string } }).error?.message).toBe(IN_A_RUN);
  expect(await t.run((ctx) => ctx.db.get('boards', board))).not.toBeNull();
});
