// KOB-9's tools for an owner's or admin's decisions, and the chat, folder, settings, property and delete forever
// tools that came with them (KOB-135, 136, 137, 139, 143). An agent decides as its device's owner, never in a run.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { DECIDE_IN_A_RUN } from './deleteForever';
import { setup, signIn } from '../tests/setup';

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
  await expect(rohits('codex@mac', 'delete_forever', { kind: 'shelf', id: 'x', confirm: 'x' })).rejects.toThrow(/kind is doc, database, row, board, channel, issue or project/);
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

test('an agent makes, lists and revokes room codes as its device owner, and a code it makes lets someone in (KOB-141)', async () => {
  const { t, ws, rohits, priyas, inRun } = await world();
  const made = await rohits('codex@mac', 'invite_create', { project: 'Vale', perms: { agents: 'view' }, max_uses: 2, expires_in_days: 7 });
  expect(made).toMatchObject({ role: 'guest', project: 'Vale', perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' } });
  expect(made.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  const guest = await signIn(t, 'Client');
  await guest.mutation(api.rooms.enter, { code: made.code });
  const listed = await rohits('codex@mac', 'invites');
  expect(listed[0]).toMatchObject({ id: made.id, code: made.code, role: 'guest', project: 'Vale', uses: 1, maxUses: 2, revoked: false });
  expect(listed[0].expires).toMatch(/^\d{4}-/);

  expect(await rohits('codex@mac', 'invite_revoke', { code: made.code.toLowerCase().replace('-', '') })).toEqual({ ok: true, code: made.code });
  const late = await signIn(t, 'Late');
  expect(await late.mutation(api.rooms.enter, { code: made.code })).toMatchObject({ ok: false });

  await expect(rohits('codex@mac', 'invite_create', { role: 'owner' })).rejects.toThrow(/role must be one of admin, member, guest; got .*owner/);
  await expect(rohits('codex@mac', 'invite_create', { perms: { chat: 'all' } })).rejects.toThrow(/perms.chat must be one of none, view, comment, edit; got .*all/);
  await expect(rohits('codex@mac', 'invite_create', { perms: { files: 'edit' } })).rejects.toThrow(/perms takes chat, issues, docs, boards, agents; not files/);
  await expect(rohits('codex@mac', 'invite_create', { max_uses: 0 })).rejects.toThrow(/max_uses must be a whole number from 1 to 10000; got 0/);
  await expect(rohits('codex@mac', 'invite_create', { expires_in_days: 400 })).rejects.toThrow(/expires_in_days must be a whole number from 1 to 365/);
  await expect(rohits('codex@mac', 'invite_revoke', { code: 'NOPE-NOPE' })).rejects.toThrow(/No such room code/);
  await expect(priyas('claude@pad', 'invite_create', {})).rejects.toThrow(/Only an owner or admin can make room codes/);
  await expect(priyas('claude@pad', 'invites')).rejects.toThrow(/Only an owner or admin can see room codes/);
  expect((await (await inRun('codex@mac'))('invite_create', {})).error?.message).toBe(DECIDE_IN_A_RUN);
  expect((await t.run((ctx) => ctx.db.query('roomCodes').collect())).filter((c) => c.workspaceId === ws)).toHaveLength(2);
});

test('an agent changes roles and access and removes someone as its device owner, never about itself or that owner (KOB-141)', async () => {
  const { t, owner, ws, vale, rohits, priyas, memberId, inRun } = await world();
  const role = async (who: string) => (await t.run((ctx) => ctx.db.get('members', who as Id<'members'>)))!.role;
  const sam = await memberId('Sam');

  expect(await rohits('codex@mac', 'member_role', { member: 'Sam', role: 'admin' })).toEqual({ member: 'Sam', role: 'admin' });
  expect(await role(sam)).toBe('admin');
  await expect(rohits('codex@mac', 'member_role', { member: 'claude@pad', role: 'admin' })).rejects.toThrow(/Agents get access per room/);
  await expect(rohits('codex@mac', 'member_role', { member: 'Sam', role: 'boss' })).rejects.toThrow(/role must be one of owner, admin, member, guest; got .*boss/);
  // Never about itself or its device's owner, whatever that owner may do.
  await expect(rohits('codex@mac', 'member_role', { member: 'codex@mac', role: 'member' })).rejects.toThrow(/cannot change its own role, access or membership, or its device owner/);
  await expect(rohits('codex@mac', 'member_role', { member: 'Rohit', role: 'member' })).rejects.toThrow(/cannot change its own role, access or membership, or its device owner/);
  await expect(priyas('claude@pad', 'member_role', { member: 'Sam', role: 'member' })).rejects.toThrow(/Only an owner or admin can change roles/);
  expect((await (await inRun('codex@mac'))('member_role', { member: 'Sam', role: 'member' })).error?.message).toBe(DECIDE_IN_A_RUN);
  expect(await role(sam)).toBe('admin');

  // Access: levels left out keep what the grant gives; null removes it.
  await rohits('codex@mac', 'member_role', { member: 'Sam', role: 'member' });
  const set = await rohits('codex@mac', 'member_access', { member: 'Sam', project: 'Vale', perms: { docs: 'view', agents: 'view' } });
  const asked = { chat: 'none', issues: 'none', docs: 'view', boards: 'none', agents: 'view' };
  expect(set).toMatchObject({ member: 'Sam', project: 'Vale', grant: asked });
  const grant = async () => (await t.run((ctx) => ctx.db.query('grants').collect())).find((g) => g.memberId === sam && g.projectId === vale);
  expect((await grant())!.perms).toEqual(asked);
  // Sam joined with a code that gives edit everywhere, so the project grant adds nothing, and the reply says so.
  expect(set.perms).toEqual({ chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' });
  expect(set.note).toMatch(/workspace-wide access is wider for chat, issues, docs, boards, agents/);
  const narrowed = await rohits('codex@mac', 'member_access', { member: 'Sam', perms: { docs: 'view' } });
  expect(narrowed.grant).toMatchObject({ docs: 'view', chat: 'edit' });
  expect(narrowed.note).toBeUndefined();
  expect(await owner.query(api.members.list, { workspaceId: ws })).toBeTruthy();
  await rohits('codex@mac', 'member_access', { member: 'Sam', project: 'Vale', perms: null });
  expect(await grant()).toBeUndefined();
  await expect(rohits('codex@mac', 'member_access', { member: 'Sam', project: 'Vale' })).rejects.toThrow(/perms is required/);
  await expect(rohits('codex@mac', 'member_access', { member: 'codex@mac', perms: { chat: 'edit' } })).rejects.toThrow(/cannot change its own/);

  // Removing someone takes their name, and takes their keys and agents with them.
  await expect(rohits('codex@mac', 'member_remove', { member: 'Priya', confirm: 'priya' })).rejects.toThrow(/Type Priya as confirm/);
  await expect(rohits('codex@mac', 'member_remove', { member: 'Rohit', confirm: 'Rohit' })).rejects.toThrow(/cannot change its own/);
  expect(await rohits('codex@mac', 'member_remove', { member: 'Priya', confirm: 'Priya' })).toEqual({ ok: true, removed: 'Priya' });
  const removed = await t.run(async (ctx) => (await ctx.db.query('members').collect()).filter((m) => m.removed).map((m) => m.name).sort());
  expect(removed).toEqual(['Priya', 'claude@pad']);
  await expect(priyas('claude@pad', 'checkin')).rejects.toThrow();
});

test('an agent adds, changes and removes dev mode sites as its device owner, never in a run (KOB-138)', async () => {
  const { owner, vale, rohits, priyas, inRun } = await world();
  await owner.mutation(api.folders.create, { projectId: vale, name: 'Feedback' });

  const made = await rohits('codex@mac', 'devmode_site_save', { project: 'Vale', name: 'Staging', origins: ['https://staging.vale.example/', 'http://localhost:5173'], folder: 'Feedback', assignee: 'Priya', priority: 2 });
  expect(made).toMatchObject({ name: 'Staging', origins: ['https://staging.vale.example', 'http://localhost:5173'], folder: 'Feedback', assignee: 'Priya', priority: 2 });
  // What the Dev mode page shows is what the agent made.
  expect((await owner.query(api.devmode.sites, { projectId: vale })).sites).toMatchObject([{ _id: made.id, name: 'Staging', priority: 2 }]);

  // Fields left out keep what the site has; null clears one.
  expect(await rohits('codex@mac', 'devmode_site_save', { project: 'Vale', site: 'staging', name: 'Staging site', assignee: null })).toEqual({
    id: made.id,
    name: 'Staging site',
    origins: ['https://staging.vale.example', 'http://localhost:5173'],
    folder: 'Feedback',
    priority: 2,
  });
  await expect(rohits('codex@mac', 'devmode_site_save', { project: 'Vale', name: 'Copy', origins: ['https://staging.vale.example'] })).rejects.toThrow(/already on Staging site/);
  await expect(rohits('codex@mac', 'devmode_site_save', { project: 'Vale', name: 'Bad', origins: ['ftp://x'] })).rejects.toThrow(/is not an origin/);
  await expect(rohits('codex@mac', 'devmode_site_save', { project: 'Vale', name: 'Bare' })).rejects.toThrow(/Give origins/);
  expect(await priyas('claude@pad', 'devmode_sites', { project: 'Vale' })).toMatchObject({ canManage: false, sites: [{ name: 'Staging site' }] });
  await expect(priyas('claude@pad', 'devmode_site_remove', { project: 'Vale', site: made.id })).rejects.toThrow(/Only an owner or admin can manage dev mode sites/);

  const run = await inRun('codex@mac');
  expect((await run('devmode_sites', { project: 'Vale' })).result).toMatchObject({ canManage: false });
  expect((await run('devmode_site_remove', { project: 'Vale', site: 'Staging site' })).error?.message).toBe(DECIDE_IN_A_RUN);

  expect(await rohits('codex@mac', 'devmode_site_remove', { project: 'Vale', site: 'Staging site' })).toEqual({ ok: true, removed: 'Staging site' });
  expect((await owner.query(api.devmode.sites, { projectId: vale })).sites).toEqual([]);
  await expect(rohits('codex@mac', 'devmode_site_remove', { project: 'Vale', site: 'Staging site' })).rejects.toThrow(/No dev mode site .*Staging site/);
});

test('an agent manages a project\'s GitHub connection as its device owner, never in a run, and a member\'s agent cannot (KOB-140)', async () => {
  const { t, owner, ws, vale, rohits, priyas, inRun, memberId } = await world();
  const addedBy = await memberId('Rohit');
  const repo = await t.run(async (ctx) => {
    await ctx.db.insert('githubInstallations', { workspaceId: ws, installationId: 7, account: 'krnl', accountType: 'Organization', addedBy });
    await ctx.db.insert('githubStrays', { workspaceId: ws, projectId: vale, installationId: 7, repoId: 9, repo: 'krnl/site', number: 4, url: 'https://github.com/krnl/site/pull/4', key: 'VAL-1', at: 1 });
    return await ctx.db.insert('githubRepos', { workspaceId: ws, projectId: vale, installationId: 7, repoId: 8, fullName: 'krnl/vale', defaultBranch: 'main', private: true, automation: true, addedBy });
  });

  const status = await rohits('codex@mac', 'github_status', { project: 'Vale' });
  expect(status).toMatchObject({ canManage: true, installed: true, repos: [{ repo: 'krnl/vale', automation: true }], strays: [{ repo: 'krnl/site', number: 4, issue: 'VAL-1' }] });
  expect(await priyas('claude@pad', 'github_status', { project: 'Vale' })).toMatchObject({ canManage: false, strays: [] });
  await expect(priyas('claude@pad', 'github_automation', { project: 'Vale', repo: 'krnl/vale', automation: false })).rejects.toThrow(/Only an owner or admin can connect GitHub/);
  await expect(rohits('codex@mac', 'github_automation', { project: 'Vale', repo: 'krnl/vale' })).rejects.toThrow(/automation is required/);

  const run = await inRun('codex@mac');
  expect((await run('github_no_repository', { project: 'Vale', no_repository: true })).error?.message).toBe(DECIDE_IN_A_RUN);
  // The tools that ask GitHub refuse in a run before they ask it.
  expect((await run('github_link', { project: 'Vale', repo: 'krnl/other' })).error?.message).toBe(DECIDE_IN_A_RUN);
  expect((await run('github_unlink', { project: 'Vale', repo: 'krnl/vale' })).error?.message).toBe(DECIDE_IN_A_RUN);
  expect((await t.run((ctx) => ctx.db.get('githubRepos', repo)))!.automation).toBe(true);

  expect(await rohits('codex@mac', 'github_dismiss_stray', { project: 'Vale', stray: status.strays[0].id })).toEqual({ ok: true, repo: 'krnl/site' });
  expect((await owner.query(api.github.forProject, { projectId: vale }))!.strays).toEqual([]);
  await expect(rohits('codex@mac', 'github_dismiss_stray', { project: 'Vale', stray: status.strays[0].id })).rejects.toThrow(/No such repository waiting here/);
  expect(await rohits('codex@mac', 'github_automation', { project: 'Vale', repo: 'krnl/vale', automation: false })).toEqual({ repo: 'krnl/vale', automation: false });
});

test('an agent changes many issues in one issue_update, skipping what it cannot change, and undoes it (KOB-148)', async () => {
  const { owner, ws, vale, rohits, priyas, memberId } = await world();
  const key = async (title: string, extra: object = {}) => (await rohits('codex@mac', 'issue_add', { project: 'Vale', title, ...extra }))[0].key as string;
  const [one, two, three] = [await key('One', { labels: ['web'] }), await key('Two'), await key('Three')];
  const done = await key('Already done', { status: 'done' });

  const r = await rohits('codex@mac', 'issue_update', { ids: [one, two, three, 'VAL-999', one], status: 'in_review', add_labels: ['launch'], remove_labels: ['web'], comment: 'Ready for a look' });
  expect(r.updated).toEqual([one, two, three]);
  expect(r.skipped).toEqual([{ issue: 'VAL-999', reason: 'no such issue here' }]);
  const read = async (k: string) => await rohits('codex@mac', 'issue', { id: k });
  expect(await read(one)).toMatchObject({ status: 'in_review', labels: ['launch'] });
  expect((await read(two)).activity.some((x: any) => x.text === 'Ready for a look')).toBe(true);

  // Only the fields the bulk bar sets; the rest are changed one issue at a time.
  await expect(rohits('codex@mac', 'issue_update', { ids: [one], title: 'x' })).rejects.toThrow(/With ids, issue_update changes .*Change title one issue at a time/);
  await expect(rohits('codex@mac', 'issue_update', { ids: [one] })).rejects.toThrow(/Choose what to change/);
  await expect(rohits('codex@mac', 'issue_update', { ids: 'VAL-1' })).rejects.toThrow(/ids must be a list/);

  // A person changes one meanwhile: Undo keeps that one as it is, and puts the others back.
  await owner.mutation(api.issues.update, { issueId: (await read(three)).id, priority: 1 });
  const undone = await rohits('codex@mac', 'issue_undo', { undo: r.undo });
  expect(undone).toEqual({ restored: 2, kept: 2, skipped: [] });
  expect(await read(one)).toMatchObject({ status: 'todo', labels: ['web'] });
  expect(await read(three)).toMatchObject({ status: 'in_review', labels: ['launch'] });
  await expect(rohits('codex@mac', 'issue_undo', { undo: [{ ...r.undo[0], before: { ...r.undo[0].before, status: 'nope' } }] })).rejects.toThrow(/undo list a bulk issue_update returned/);

  // An issue the agent cannot change is skipped, not a failure of the rest.
  const leadership = await owner.mutation(api.folders.create, { projectId: vale, name: 'Leadership' });
  await owner.mutation(api.folders.setAccess, { folderId: leadership, members: [await memberId('Rohit')] });
  const hidden = (await owner.mutation(api.issues.create, { projectId: vale, title: 'Hidden', folderId: leadership })).id;
  const mixed = await priyas('claude@pad', 'issue_update', { ids: [two, hidden, done], priority: 2 });
  expect(mixed.updated).toEqual([two, done]);
  expect(mixed.skipped).toEqual([{ issue: hidden, reason: 'no such issue here' }]);
  void ws;
});

test('an agent moves issues to another project, and their old keys still find them (KOB-148)', async () => {
  const { owner, ws, vale, rohits } = await world();
  const docs = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Docs site' });
  await owner.mutation(api.projects.update, { projectId: docs, key: 'DOC' });
  const keys = [];
  for (const title of ['Navbar', 'Footer']) keys.push((await rohits('codex@mac', 'issue_add', { project: 'Vale', title }))[0].key as string);
  const r = await rohits('codex@mac', 'issue_move', { ids: [...keys, 'VAL-999'], project: 'Docs site' });
  expect(r.moved).toEqual([{ from: keys[0], to: 'DOC-1' }, { from: keys[1], to: 'DOC-2' }]);
  expect(r.skipped).toEqual([{ issue: 'VAL-999', reason: 'no such issue here' }]);
  expect(await rohits('codex@mac', 'issue', { id: keys[0] })).toMatchObject({ key: 'DOC-1', title: 'Navbar' });
  await expect(rohits('codex@mac', 'issue_move', { ids: keys, project: 'Nowhere' })).rejects.toThrow(/No project/);
  void vale;
});
