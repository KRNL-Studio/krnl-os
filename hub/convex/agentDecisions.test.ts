// KOB-9's tools for an owner's or admin's decisions, and the chat, folder, settings, property and delete forever
// tools that came with them (KOB-135, 136, 137, 139, 143). An agent decides as its device's owner, never in a run.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { DECIDE_IN_A_RUN } from './deleteForever';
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
  const device = async (who: typeof owner, label: string) => {
    const tokenHash = await sha256((await who.mutation(api.keys.create, { workspaceId: ws, label })).key);
    return (agent: string, action: string, args: object = {}) =>
      t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  };
  const memberId = async (who: string) =>
    (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === who)!.member._id;
  // Rohit owns the workspace; Priya is a member, whose device was set up while she was an admin.
  const rohits = await device(owner, 'MacBook');
  await owner.mutation(api.members.setRole, { memberId: await memberId('Priya'), role: 'admin' });
  const priyas = await device(priya, 'ThinkPad');
  await owner.mutation(api.members.setRole, { memberId: await memberId('Priya'), role: 'member' });
  await rohits('codex@mac', 'checkin');
  await priyas('claude@pad', 'checkin');
  const channel = (id: string) => t.run((ctx) => ctx.db.get('channels', id as Id<'channels'>));
  /** A call with a run's own token, as an agent inside a run makes it. */
  const inRun = async (agent: string) => {
    const runId = await owner.action(api.runs.start, { agentId: await memberId(agent), prompt: 'Tidy up' });
    const claimed = await rohits(agent, 'run_claim', { id: runId, device: 'mac', runner: 'r1', hold: true, levels: true });
    return async (action: string, args: object) =>
      (await (
        await t.fetch('/api/agent', {
          method: 'POST',
          headers: { authorization: `Bearer ${claimed.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ action, args }),
        })
      ).json()) as { result?: any; error?: { message: string } };
  };
  return { t, owner, priya, sam, ws, vale, rohits, priyas, memberId, channel, inRun };
}

test('an agent renames a channel and sets its topic, and archives and restores it as its device owner, never in a run (KOB-135)', async () => {
  const { owner, ws, vale, rohits, priyas, channel, inRun } = await world();
  const id = await owner.mutation(api.channels.create, { workspaceId: ws, projectId: vale, name: 'launch' });

  expect(await rohits('codex@mac', 'channel_update', { channel: '#launch', project: 'Vale', name: 'Launch Day', topic: 'Friday' })).toEqual({
    id,
    name: 'launch-day',
    topic: 'Friday',
    archived: false,
  });
  // A member's agent renames, as its owner may, but archiving is an owner's or admin's decision.
  await priyas('claude@pad', 'channel_update', { channel: id, topic: 'Saturday' });
  expect((await channel(id))!.topic).toBe('Saturday');
  await expect(priyas('claude@pad', 'channel_update', { channel: id, archived: true })).rejects.toThrow(/Only an owner or admin can archive/);
  expect((await channel(id))!.archivedAt).toBeUndefined();

  expect((await rohits('codex@mac', 'channel_update', { channel: 'launch-day', project: 'Vale', archived: true })).archived).toBe(true);
  expect((await channel(id))!.archivedAt).toBeGreaterThan(0);
  // An archived channel changes only once it is restored; found by name, as no live one has it.
  await expect(rohits('codex@mac', 'channel_update', { channel: 'launch-day', project: 'Vale', name: 'x' })).rejects.toThrow(/archived.*archived: false/);
  expect(await rohits('codex@mac', 'channel_update', { channel: 'launch-day', project: 'Vale', archived: false, name: 'go-live' })).toMatchObject({ name: 'go-live', archived: false });

  await expect(rohits('codex@mac', 'channel_update', { channel: 'general', project: 'Vale', archived: true })).rejects.toThrow(/keeps its general channel/);
  await expect(rohits('codex@mac', 'channel_update', { channel: 'nowhere', project: 'Vale', topic: 'x' })).rejects.toThrow(/No channel #nowhere in Vale/);
  await expect(rohits('codex@mac', 'channel_update', { channel: id })).rejects.toThrow(/Give a new name, a topic or archived/);
  await expect(rohits('codex@mac', 'channel_update', { channel: id, topic: 'x'.repeat(201) })).rejects.toThrow(/topic is 201 characters; the limit is 200/);

  // In a run the rename goes through, and the archive is refused.
  const run = await inRun('codex@mac');
  expect((await run('channel_update', { channel: id, topic: 'From a run' })).result).toMatchObject({ topic: 'From a run' });
  expect((await run('channel_update', { channel: id, archived: true })).error?.message).toBe(DECIDE_IN_A_RUN);
  expect((await channel(id))!.archivedAt).toBeUndefined();
});

test('an agent lets someone a message mentioned into its channel as its device owner, and tells them (KOB-135)', async () => {
  const { t, owner, ws, vale, rohits, priyas, memberId, channel } = await world();
  const folder = await owner.mutation(api.folders.create, { projectId: vale, name: 'Leadership' });
  const codex = await memberId('codex@mac');
  const claude = await memberId('claude@pad');
  await owner.mutation(api.folders.setAccess, { folderId: folder, members: [codex, claude, await memberId('Priya')] });
  const id = await owner.mutation(api.channels.create, { workspaceId: ws, projectId: vale, folderId: folder, name: 'plans' });
  const sam = await memberId('Sam');
  const sent = await rohits('codex@mac', 'post', { project: 'Vale', channel: 'plans', text: 'Can @Sam check the budget?' });
  expect(sent.notTold).toEqual(['Sam']);

  await expect(priyas('claude@pad', 'mention_share', { message: sent.id, member: 'Sam' })).rejects.toThrow(/Only an owner or admin can choose who sees a channel/);
  await expect(rohits('codex@mac', 'mention_share', { message: sent.id, member: 'Priya' })).rejects.toThrow(/does not mention them/);
  expect(await rohits('codex@mac', 'mention_share', { message: sent.id, member: 'Sam' })).toEqual({ ok: true, channel: '#plans', member: 'Sam' });

  const opened = await t.run((ctx) => ctx.db.get('folders', folder));
  expect(opened!.restrictedTo).toContain(sam);
  const told = await t.run(async (ctx) => (await ctx.db.query('notifications').collect()).filter((n) => n.recipientId === sam && n.kind === 'mention'));
  expect(told).toHaveLength(1);
  expect((await channel(id))!.name).toBe('plans');
  // A message the agent cannot see is not there for it.
  await expect(rohits('codex@mac', 'mention_share', { message: 'nope', member: 'Sam' })).rejects.toThrow(/No such message/);
});

test('an agent chooses who sees a folder as its device owner, by name, and opens it again with null (KOB-139)', async () => {
  const { t, owner, vale, rohits, priyas, memberId, inRun } = await world();
  await owner.mutation(api.folders.create, { projectId: vale, name: 'Hiring' });
  const restricted = async () => (await t.run((ctx) => ctx.db.query('folders').collect())).find((f) => f.name === 'Hiring')!.restrictedTo;
  // A member's agent organises folders, as its owner may, but who sees one is an owner's or admin's decision.
  await expect(priyas('claude@pad', 'folder_access', { project: 'Vale', folder: 'Hiring', members: ['Priya'] })).rejects.toThrow(/Only an owner or admin can choose who sees a folder/);

  expect(await rohits('codex@mac', 'folder_access', { project: 'Vale', folder: 'Hiring', members: ['Priya', 'codex@mac'] })).toEqual({
    folder: 'Hiring',
    restricted: true,
    members: ['Priya', 'codex@mac'],
  });
  expect(await restricted()).toEqual([await memberId('Priya'), await memberId('codex@mac')]);
  // An agent goes in only beside its device's owner, unless that owner is an owner or admin.
  await expect(rohits('codex@mac', 'folder_access', { project: 'Vale', folder: 'Hiring', members: ['claude@pad'] })).rejects.toThrow(/Add Priya first/);
  await expect(rohits('codex@mac', 'folder_access', { project: 'Vale', folder: 'Hiring', members: ['Nobody'] })).rejects.toThrow(/Nobody called .*Nobody/);
  await expect(rohits('codex@mac', 'folder_access', { project: 'Vale', folder: 'Hiring', members: 'Priya' })).rejects.toThrow(/members must be a list/);
  await expect(rohits('codex@mac', 'folder_access', { project: 'Vale', folder: 'Hiring', members: Array(501).fill('Priya') })).rejects.toThrow(/members has 501 items; the limit is 500/);
  expect((await (await inRun('codex@mac'))('folder_access', { project: 'Vale', folder: 'Hiring', members: null })).error?.message).toBe(DECIDE_IN_A_RUN);
  expect(await restricted()).toHaveLength(2);

  expect(await rohits('codex@mac', 'folder_access', { project: 'Vale', folder: 'Hiring', members: null })).toEqual({ folder: 'Hiring', restricted: false });
  expect(await restricted()).toBeUndefined();
});

test('an agent renames the workspace as its device owner, never in a run, and a long name is refused, not cut (KOB-143)', async () => {
  const { owner, ws, rohits, priyas, inRun } = await world();
  const name = async () => (await owner.query(api.workspaces.get, { workspaceId: ws }))!.workspace.name;
  expect(await rohits('codex@mac', 'workspace_update', { name: '  KRNL Studio  ' })).toEqual({ name: 'KRNL Studio' });
  expect(await name()).toBe('KRNL Studio');
  await expect(rohits('codex@mac', 'workspace_update', { name: 'x'.repeat(61) })).rejects.toThrow(/name is 61 characters; the limit is 60/);
  await expect(rohits('codex@mac', 'workspace_update', { name: '   ' })).rejects.toThrow(/Name cannot be empty/);
  await expect(priyas('claude@pad', 'workspace_update', { name: 'Mine now' })).rejects.toThrow(/Only an owner or admin can change the workspace/);
  expect((await (await inRun('codex@mac'))('workspace_update', { name: 'From a run' })).error?.message).toBe(DECIDE_IN_A_RUN);
  expect(await name()).toBe('KRNL Studio');
});

test('an agent deletes a channel, an issue and an archived project for good, each by the name it goes by (KOB-137)', async () => {
  const { t, owner, ws, vale, rohits, priyas } = await world();
  const gone = async (table: 'channels' | 'issues' | 'projects', id: string) => (await t.run((ctx) => ctx.db.get(table as never, id as never))) === null;
  const settle = () => t.finishAllScheduledFunctions(() => {});

  const id = await owner.mutation(api.channels.create, { workspaceId: ws, projectId: vale, name: 'old-news' });
  await expect(rohits('codex@mac', 'delete_forever', { kind: 'channel', id: 'old-news', project: 'Vale', confirm: 'old-news' })).rejects.toThrow(/Type #old-news/);
  await expect(priyas('claude@pad', 'delete_forever', { kind: 'channel', id, confirm: '#old-news' })).rejects.toThrow(/Only an owner or admin can delete a channel/);
  expect(await rohits('codex@mac', 'delete_forever', { kind: 'channel', id: 'old-news', project: 'Vale', confirm: '#old-news' })).toMatchObject({ ok: true });
  await settle();
  expect(await gone('channels', id)).toBe(true);

  // An issue by its key. Its maker may delete it for good; so may an owner's agent.
  const [mine] = await priyas('claude@pad', 'issue_add', { project: 'Vale', title: 'Mistaken report' });
  await expect(priyas('claude@pad', 'delete_forever', { kind: 'issue', id: mine.key, project: 'Vale', confirm: mine.key })).rejects.toThrow(/project names where a channel is/);
  expect(await priyas('claude@pad', 'delete_forever', { kind: 'issue', id: mine.key, confirm: mine.key })).toMatchObject({ ok: true });
  await settle();
  expect(await gone('issues', mine.id)).toBe(true);
  await expect(priyas('claude@pad', 'delete_forever', { kind: 'issue', id: 'VAL-99', confirm: 'VAL-99' })).rejects.toThrow(/No such issue/);

  // A project only once it is archived, and only by an owner's or admin's agent.
  await expect(rohits('codex@mac', 'delete_forever', { kind: 'project', id: 'Vale', confirm: 'Vale' })).rejects.toThrow(/Archive the project first/);
  await owner.mutation(api.projects.update, { projectId: vale, status: 'archived' });
  await expect(priyas('claude@pad', 'delete_forever', { kind: 'project', id: 'VAL', confirm: 'Vale' })).rejects.toThrow(/Only an owner or admin can delete a project/);
  let done = (await rohits('codex@mac', 'delete_forever', { kind: 'project', id: 'VAL', confirm: 'Vale' })).done;
  while (!done) {
    await settle();
    done = (await rohits('codex@mac', 'delete_forever', { kind: 'project', id: vale, confirm: 'Vale' }).catch(() => ({ done: true }))).done;
  }
  await settle();
  expect(await gone('projects', vale)).toBe(true);
  await expect(rohits('codex@mac', 'delete_forever', { kind: 'shelf', id: 'x', confirm: 'x' })).rejects.toThrow(/kind is doc, database, board, channel, issue or project/);
}, 60_000);

test('an agent changes several database properties in one step, so two can swap names (KOB-136)', async () => {
  const { t, owner, ws, rohits } = await world();
  const database = await owner.mutation(api.databases.create, { workspaceId: ws, name: 'Bugs' });
  await rohits('codex@mac', 'db_property_add', { database, property: { name: 'Owner', type: 'text' } });
  await rohits('codex@mac', 'db_property_add', { database, property: { name: 'Reviewer', type: 'text' } });
  const props = async () => (await t.run((ctx) => ctx.db.get('databases', database)))!.properties;
  const before = await props();
  const id = (name: string) => before.find((p) => p.name === name)!.id;

  // One at a time, the first rename would clash with the other's name.
  await expect(rohits('codex@mac', 'db_property_update', { database, property: 'Owner', name: 'Reviewer' })).rejects.toThrow();
  const after = await rohits('codex@mac', 'db_properties_update', {
    database,
    changes: [
      { property: 'Owner', name: 'Reviewer' },
      { property: 'Reviewer', name: 'Owner', settings: { hideWhenEmpty: true } },
    ],
  });
  expect(after.find((p: { id: string }) => p.id === id('Owner')).name).toBe('Reviewer');
  expect(after.find((p: { id: string }) => p.id === id('Reviewer'))).toMatchObject({ name: 'Owner' });
  expect((await props()).map((p) => p.id)).toEqual(before.map((p) => p.id));

  await expect(rohits('codex@mac', 'db_properties_update', { database, changes: [{ property: 'Owner', name: 'A' }, { property_id: id('Reviewer'), name: 'B' }] })).rejects.toThrow(/changes\[1\]: Owner is changed twice/);
  await expect(rohits('codex@mac', 'db_properties_update', { database, changes: [{ property: 'Owner', type: 'number' }] })).rejects.toThrow(/changes\[0\] takes property, property_id, name, settings; not type/);
  await expect(rohits('codex@mac', 'db_properties_update', { database, changes: [] })).rejects.toThrow(/changes must be a list of property changes/);
  await expect(rohits('codex@mac', 'db_properties_update', { database, changes: [{ property: 'Nope', name: 'A' }] })).rejects.toThrow(/Nope/);
});
