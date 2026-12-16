// The tools KOB-9 adds so an agent can do what a person does in the app, on the real engine.
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';
import postgres from 'postgres';
import { recordUpload } from '../server/engine/runtime';
import { createTools } from '../public/agent/atlas-tools.mjs';

async function workspace(t: ReturnType<typeof setup>, person: string, name: string) {
  const owner = await signIn(t, person);
  const workspaceId = await owner.mutation(api.workspaces.create, { name });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: `${person}'s device` });
  const tokenHash = await sha256(key);
  const call = (agent: string, action: string, args: object = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  const memberId = async (who: string) =>
    (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === who)!.member._id;
  return { owner, workspaceId, call, memberId, tokenHash };
}

test('an agent edits its own message, tells who it newly mentions, and edits nobody else’s', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const mine = await call('codex@test', 'post', { text: 'Draft is up' });
  const theirs = await call('claude@test', 'post', { text: 'Not yours' });
  const general = (await owner.query(api.workspaces.get, { workspaceId }))!.channels.find((c) => !c.projectId)!._id;
  const byPerson = await owner.mutation(api.messages.send, { channelId: general, body: 'A person said this' });

  expect(await call('codex@test', 'message_edit', { id: mine.id, text: 'Draft is ready for @Rohit' })).toEqual({
    ok: true,
  });
  const rohit = await memberId('Rohit');
  const told = await t.run(async (ctx: any) =>
    (await ctx.db.query('notifications').collect()).filter((n: any) => n.recipientId === rohit && n.kind === 'mention'),
  );
  expect(told).toHaveLength(1);

  await expect(call('codex@test', 'message_edit', { id: theirs.id, text: 'Changed' })).rejects.toThrow(
    /only edit your own/,
  );
  await expect(call('codex@test', 'message_edit', { id: byPerson, text: 'Changed' })).rejects.toThrow(
    /only edit your own/,
  );
  await expect(call('codex@test', 'message_edit', { id: mine.id, text: '   ' })).rejects.toThrow(/cannot be empty/);
  await expect(call('codex@test', 'message_edit', { id: 'not-an-id', text: 'Changed' })).rejects.toThrow(
    /No such message/,
  );

  const elsewhere = await workspace(t, 'Priya', 'Private');
  const hidden = await elsewhere.call('codex@priya', 'post', { text: 'Private note' });
  await expect(call('codex@test', 'message_edit', { id: hidden.id, text: 'Changed' })).rejects.toThrow(
    /No such message/,
  );

  const feed = await owner.query(api.messages.list, {
    channelId: general,
    paginationOpts: { numItems: 20, cursor: null },
  });
  const bodies = feed.page.map((m) => m.message.body);
  expect(bodies).toContain(`Draft is ready for <@${rohit}>`);
  expect(bodies).toEqual(expect.arrayContaining(['Not yours', 'A person said this']));
  expect(feed.page.find((m) => m.message._id === mine.id)!.message.editedAt).toBeGreaterThan(0);
});

test('an agent cancels a run it may manage once, and no run it may not', async () => {
  const t = setup();
  const { owner, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  await call('codex@test', 'checkin');
  await call('claude@test', 'checkin');
  const runner = await memberId('claude@test');
  const status = async (id: string) => (await t.run(async (ctx: any) => ctx.db.get('runs', id))).status;

  const first = await owner.action(api.runs.start, { agentId: runner, prompt: 'Draft the plan' });
  expect(await call('codex@test', 'run_cancel', { id: first })).toEqual({ cancelled: true });
  expect(await status(first)).toBe('cancelled');
  expect(await call('codex@test', 'run_cancel', { id: first })).toEqual({ cancelled: false });

  // Viewing runs is not enough to stop one.
  const second = await owner.action(api.runs.start, { agentId: runner, prompt: 'Review the plan' });
  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' },
  });
  await expect(call('codex@test', 'run_cancel', { id: second })).rejects.toThrow(/edit access to agents/);
  expect(await status(second)).toBe('queued');

  const elsewhere = await workspace(t, 'Priya', 'Private');
  await elsewhere.call('codex@priya', 'checkin');
  const hidden = await elsewhere.owner.action(api.runs.start, {
    agentId: await elsewhere.memberId('codex@priya'),
    prompt: 'Private',
  });
  await expect(call('claude@test', 'run_cancel', { id: hidden })).rejects.toThrow(/No such run/);
  await expect(call('claude@test', 'run_cancel', { id: 'not-an-id' })).rejects.toThrow(/No such run/);
  expect(await status(hidden)).toBe('queued');
});

test('an agent renames, archives and restores a board it may edit, and finds an archived one only by its id', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const id = await owner.mutation(api.boards.create, { workspaceId, name: 'Launch map' });
  const archived = async () => (await t.run(async (ctx: any) => ctx.db.get('boards', id))).archived;

  expect(await call('codex@test', 'board_update', { id, name: '  Launch plan  ' })).toEqual({
    id,
    name: 'Launch plan',
    archived: false,
  });
  expect(await call('codex@test', 'board_update', { id: 'Launch plan', archived: true })).toMatchObject({ archived: true });
  await expect(call('codex@test', 'board_update', { id: 'Launch plan', archived: false })).rejects.toThrow(/No board/);
  expect(await call('codex@test', 'board_update', { id, archived: false })).toMatchObject({ archived: false });
  expect(await archived()).toBe(false);
  await expect(call('codex@test', 'board_update', { id, archived: 'yes' })).rejects.toThrow(/archived must be true or false/);

  // Seeing boards is not enough to change one, archived or not.
  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'view', agents: 'edit' },
  });
  await expect(call('codex@test', 'board_update', { id, name: 'Mine now' })).rejects.toThrow(/cannot edit/);
  await call('claude@test', 'board_update', { id, archived: true });
  await expect(call('codex@test', 'board_update', { id, archived: false })).rejects.toThrow(/edit access to boards/);
  expect(await archived()).toBe(true);

  const elsewhere = await workspace(t, 'Priya', 'Private');
  const hidden = await elsewhere.owner.mutation(api.boards.create, { workspaceId: elsewhere.workspaceId, name: 'Private' });
  await expect(call('claude@test', 'board_update', { id: hidden, name: 'Taken' })).rejects.toThrow(/No board/);
  await elsewhere.call('codex@priya', 'board_update', { id: hidden, archived: true });
  await expect(call('claude@test', 'board_update', { id: hidden, archived: false })).rejects.toThrow(/No board/);
  expect((await t.run(async (ctx: any) => ctx.db.get('boards', hidden))).name).toBe('Private');
});

test('an agent renames a page, sets its icon and font, and archives and restores it with its subpages', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const page = await owner.mutation(api.docs.create, { workspaceId, title: 'Launch plan' });
  const sub = await owner.mutation(api.docs.create, { workspaceId, parentId: page, title: 'Venues' });
  const row = async (id: string) => t.run(async (ctx: any) => ctx.db.get('docs', id));

  expect(await call('codex@test', 'doc_update', { id: page, title: 'Launch brief', icon: '🚀', font: 'serif' })).toEqual({
    id: page,
    title: 'Launch brief',
    icon: '🚀',
    font: 'serif',
    archived: false,
  });
  expect(await call('codex@test', 'doc_update', { id: page, icon: null, font: 'default' })).toMatchObject({
    icon: null,
    font: 'default',
  });
  await expect(call('codex@test', 'doc_update', { id: page, font: 'comic' })).rejects.toThrow(/Invalid font/);

  expect(await call('codex@test', 'doc_update', { id: 'Launch brief', archived: true })).toMatchObject({ archived: true });
  expect((await row(sub)).archived).toBe(true);
  await expect(call('codex@test', 'doc_update', { id: 'Launch brief', archived: false })).rejects.toThrow(/No doc/);
  await call('codex@test', 'doc_update', { id: page, archived: false });
  expect([(await row(page)).archived, (await row(sub)).archived]).toEqual([false, false]);

  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'view', boards: 'edit', agents: 'edit' },
  });
  await expect(call('codex@test', 'doc_update', { id: page, title: 'Mine now' })).rejects.toThrow(/edit access to docs/);
  expect((await row(page)).title).toBe('Launch brief');

  const elsewhere = await workspace(t, 'Priya', 'Private');
  const hidden = await elsewhere.owner.mutation(api.docs.create, { workspaceId: elsewhere.workspaceId, title: 'Private' });
  await expect(call('claude@test', 'doc_update', { id: hidden, archived: true })).rejects.toThrow(/No doc/);
  expect((await row(hidden)).archived).toBe(false);
});

test('an agent renames a database and sets its icon and description, with edit access to docs only', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Launches' });

  expect(
    await call('codex@test', 'db_update', { database, name: '  Roadmap  ', icon: '🗺️', description: 'What ships when' }),
  ).toEqual({ id: database, name: 'Roadmap', icon: '🗺️', description: 'What ships when' });
  await expect(call('codex@test', 'db_update', { database, name: 'x'.repeat(201) })).rejects.toThrow(/at most 200/);
  await expect(call('codex@test', 'db_update', { database, icon: 7 })).rejects.toThrow(/Icon must be text/);

  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'view', boards: 'edit', agents: 'edit' },
  });
  await expect(call('codex@test', 'db_update', { database, name: 'Mine now' })).rejects.toThrow(/edit access to docs/);

  const elsewhere = await workspace(t, 'Priya', 'Private');
  const hidden = await elsewhere.owner.mutation(api.databases.create, { workspaceId: elsewhere.workspaceId, name: 'Private' });
  await expect(call('claude@test', 'db_update', { database: hidden, name: 'Taken' })).rejects.toThrow(/No such database/);
  const names = await t.run(async (ctx: any) => [(await ctx.db.get('databases', database)).name, (await ctx.db.get('databases', hidden)).name]);
  expect(names).toEqual(['Roadmap', 'Private']);
});

test('an agent renames, moves and deletes folders, and never changes who can see what is in them', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const add = (name: string, parent?: string) => call('codex@test', 'folder_add', { project: 'Launch', name, parent });
  const marketing = await add('Marketing');
  await add('Campaigns', 'Marketing');
  const archive = await add('Archive');
  const folder = (id: string) => t.run(async (ctx: any) => ctx.db.get('folders', id));

  expect(await call('codex@test', 'folder_update', { project: 'Launch', folder: 'Marketing / Campaigns', name: 'Launches' })).toMatchObject({
    path: 'Marketing / Launches',
  });
  expect(await call('codex@test', 'folder_update', { project: 'Launch', folder: 'Marketing / Launches', parent: '' })).toMatchObject({
    path: 'Launches',
  });
  expect(await call('codex@test', 'folder_update', { project: 'Launch', folder: 'Launches', parent: 'Archive' })).toMatchObject({
    path: 'Archive / Launches',
  });
  await call('codex@test', 'folder_update', { project: 'Launch', folder: 'Archive', before: 'Marketing' });
  expect((await folder(archive.id)).order).toBeLessThan((await folder(marketing.id)).order);
  await expect(call('codex@test', 'folder_update', { project: 'Launch', folder: 'Archive' })).rejects.toThrow(/Give a new name/);
  await expect(call('codex@test', 'folder_update', { project: 'Launch', folder: 'Archive', parent: 'Archive / Launches' })).rejects.toThrow(
    /cannot go inside itself/,
  );

  // Deleting a folder loses nothing: what was filed in it moves up.
  const page = await owner.mutation(api.docs.create, { workspaceId, projectId, folderId: archive.id, title: 'Old plan' });
  expect(await call('codex@test', 'folder_delete', { project: 'Launch', folder: 'Archive' })).toEqual({ moved: 2 });
  expect(await folder(archive.id)).toBeNull();
  expect((await t.run(async (ctx: any) => ctx.db.get('docs', page))).folderId).toBeUndefined();

  // Moving out of a restricted folder, or deleting it, would show its contents to more people.
  const secret = await add('Hiring', 'Marketing');
  await owner.mutation(api.folders.setAccess, {
    folderId: marketing.id,
    members: [await memberId('Rohit'), await memberId('codex@test')],
  });
  await expect(call('codex@test', 'folder_update', { project: 'Launch', folder: 'Marketing / Hiring', parent: '' })).rejects.toThrow(
    /only an owner or admin/,
  );
  await expect(call('codex@test', 'folder_delete', { project: 'Launch', folder: 'Marketing' })).rejects.toThrow(/only an owner or admin/);
  expect((await folder(secret.id)).parentId).toBe(marketing.id);

  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'view' },
  });
  await expect(call('codex@test', 'folder_update', { project: 'Launch', folder: 'Launches', name: 'Mine' })).rejects.toThrow(
    /edit access in this project/,
  );

  const elsewhere = await workspace(t, 'Priya', 'Private');
  await elsewhere.owner.mutation(api.projects.create, { workspaceId: elsewhere.workspaceId, name: 'Launch' });
  const hidden = await elsewhere.call('codex@priya', 'folder_add', { project: 'Launch', name: 'Private' });
  await expect(call('claude@test', 'folder_delete', { project: 'Launch', folder: hidden.id })).rejects.toThrow(/No folder/);
  expect(await folder(hidden.id)).not.toBeNull();
});

test('an agent reads, writes and deletes comments on a database row, as a person with the same access may', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Launches' });
  const {
    ids: [row],
  } = await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Spring launch' }] });
  const theirs = await owner.mutation(api.databasePages.comment, { databaseId: database, rowId: row, body: 'Needs a date' });

  const { id: mine } = await call('codex@test', 'db_row_comment', { database, row, text: '  The date is 3 March  ' });
  const read = await call('codex@test', 'db_row_comments', { database, row });
  expect(read.comments.map((c: any) => [c.author, c.text, c.canRemove])).toEqual([
    ['codex@test', 'The date is 3 March', true],
    ['Rohit', 'Needs a date', true],
  ]);
  expect(read.nextCursor).toBeNull();
  await expect(call('codex@test', 'db_row_comment', { database, row, text: '   ' })).rejects.toThrow(/10,000 characters or less/);

  // Commenting needs comment access; removing someone else's comment needs edit access.
  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'comment', boards: 'edit', agents: 'edit' },
  });
  await expect(call('codex@test', 'db_row_comment_delete', { id: theirs })).rejects.toThrow(/only remove your own/);
  expect(await call('codex@test', 'db_row_comment_delete', { id: mine })).toEqual({ ok: true });
  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'view', boards: 'edit', agents: 'edit' },
  });
  await expect(call('codex@test', 'db_row_comment', { database, row, text: 'Again' })).rejects.toThrow(/comment access to docs/);
  expect((await call('codex@test', 'db_row_comments', { database, row })).comments.map((c: any) => c.text)).toEqual(['Needs a date']);
  expect(await call('claude@test', 'db_row_comment_delete', { id: theirs })).toEqual({ ok: true });

  const elsewhere = await workspace(t, 'Priya', 'Private');
  const hiddenDb = await elsewhere.owner.mutation(api.databases.create, { workspaceId: elsewhere.workspaceId, name: 'Private' });
  const {
    ids: [hiddenRow],
  } = await elsewhere.call('codex@priya', 'db_rows_add', { database: hiddenDb, rows: [{ Name: 'Secret' }] });
  const hidden = await elsewhere.owner.mutation(api.databasePages.comment, { databaseId: hiddenDb, rowId: hiddenRow, body: 'Private' });
  await expect(call('claude@test', 'db_row_comments', { database: hiddenDb, row: hiddenRow })).rejects.toThrow(/No such database/);
  await expect(call('claude@test', 'db_row_comment', { database: hiddenDb, row: hiddenRow, text: 'Hi' })).rejects.toThrow(/No such database/);
  await expect(call('claude@test', 'db_row_comment_delete', { id: hidden })).rejects.toThrow(/No such comment/);
  await expect(call('claude@test', 'db_row_comment', { database, row: hiddenRow, text: 'Hi' })).rejects.toThrow(/No such row/);
});

test('an agent adds rows under another and moves rows between levels, as sub-items are in the app', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Plan' });
  const other = await owner.mutation(api.databases.create, { workspaceId, name: 'Other' });
  const add = async (rows: object[], parent?: string) =>
    (await call('codex@test', 'db_rows_add', { database, rows, parent })).ids as string[];
  const parentOf = async (id: string) => (await t.run(async (ctx: any) => ctx.db.get('databaseRows', id))).parentId ?? null;

  const [launch] = await add([{ Name: 'Launch' }]);
  const [venue, invites] = await add([{ Name: 'Venue' }, { Name: 'Invites' }], launch);
  expect([await parentOf(venue), await parentOf(invites)]).toEqual([launch, launch]);

  // Moved under a sibling, it takes its own sub-items with it; back to the top with null.
  const [list] = await add([{ Name: 'Guest list' }], invites);
  await call('codex@test', 'db_row_move', { database, row: invites, parent: venue });
  const ancestors = (await t.run(async (ctx: any) => ctx.db.get('databaseRows', list))).ancestors;
  expect(ancestors).toEqual([launch, venue, invites]);
  expect(await call('codex@test', 'db_row_move', { database, row: invites, parent: null })).toHaveProperty('batchId');
  expect(await parentOf(invites)).toBeNull();

  await expect(call('codex@test', 'db_row_move', { database, row: launch, parent: venue })).rejects.toThrow(/its own ancestor/);
  let deepest = launch;
  for (let i = 0; i < 4; i++) [deepest] = await add([{ Name: `Level ${i + 2}` }], deepest);
  await expect(add([{ Name: 'Too deep' }], deepest)).rejects.toThrow(/five levels deep/);
  const [elsewhere] = (await call('codex@test', 'db_rows_add', { database: other, rows: [{ Name: 'Other row' }] })).ids;
  await expect(call('codex@test', 'db_row_move', { database, row: venue, parent: elsewhere })).rejects.toThrow(/No such parent/);
  await expect(call('codex@test', 'db_row_move', { database, row: 'not-a-row', parent: null })).rejects.toThrow(/No such row/);

  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'comment', boards: 'edit', agents: 'edit' },
  });
  await expect(call('codex@test', 'db_row_move', { database, row: venue, parent: null })).rejects.toThrow(/edit access to docs/);
  expect(await parentOf(venue)).toBe(launch);
});

test('an agent makes, changes, copies, orders and deletes database templates, with presets by property name', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Bugs' });
  await call('codex@test', 'db_property_add', { database, property: { name: 'Due', type: 'date' } });
  await call('codex@test', 'db_property_add', { database, property: { name: 'Owner', type: 'person' } });

  const { id: bug } = await call('codex@test', 'db_template_save', {
    database,
    name: 'Bug report',
    values: { Name: 'Bug: ', Due: '@today', Owner: '@me' },
  });
  await call('codex@test', 'db_template_save', { database, name: 'Idea', values: {} });
  const listed = await call('codex@test', 'db_templates', { database });
  expect(listed.map((x: any) => [x.name, x.presets])).toEqual([
    ['Bug report', { Name: 'Bug: ', Due: { start: '@today' }, Owner: ['@me'] }],
    ['Idea', {}],
  ]);

  // A row made from it fills in the tokens for whoever makes it.
  await call('codex@test', 'db_templates_set', { database, default: 'Bug report', order: ['Idea', 'Bug report'] });
  const {
    ids: [row],
  } = await call('claude@test', 'db_rows_add', { database, rows: [{}] });
  const values = (await t.run(async (ctx: any) => ctx.db.get('databaseRows', row))).values;
  const props = (await t.run(async (ctx: any) => ctx.db.get('databases', database))).properties;
  const id = (name: string) => props.find((p: any) => p.name === name).id;
  expect(values[id('Owner')]).toEqual([await memberId('claude@test')]);
  expect(values[id('Due')]).toEqual({ start: new Date().toISOString().slice(0, 10) });
  expect((await call('codex@test', 'db_templates', { database })).map((x: any) => [x.name, x.default])).toEqual([
    ['Idea', false],
    ['Bug report', true],
  ]);

  expect(await call('codex@test', 'db_template_save', { database, template: bug, name: 'Bug' })).toEqual({ id: bug });
  const copy = await call('codex@test', 'db_template_duplicate', { database, template: 'Bug' });
  expect(copy.name).toBe('Bug copy');
  await expect(call('codex@test', 'db_template_save', { database, name: 'Idea' })).rejects.toThrow(/unique template name/);
  await expect(call('codex@test', 'db_templates_set', { database, order: ['Idea'] })).rejects.toThrow(/every template once/);
  await expect(call('codex@test', 'db_template_save', { database, name: 'Auto', values: { Missing: 1 } })).rejects.toThrow(
    /No property Missing/,
  );
  expect(await call('codex@test', 'db_template_delete', { database, template: 'Bug' })).toEqual({ ok: true });
  expect((await call('codex@test', 'db_templates', { database })).map((x: any) => x.name)).toEqual(['Idea', 'Bug copy']);
  expect((await t.run(async (ctx: any) => ctx.db.get('databases', database))).defaultTemplateId).toBeUndefined();

  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'comment', boards: 'edit', agents: 'edit' },
  });
  await expect(call('codex@test', 'db_template_delete', { database, template: 'Idea' })).rejects.toThrow(/edit access to docs/);
  await expect(call('codex@test', 'db_templates_set', { database, default: null })).rejects.toThrow(/edit access to docs/);
});

test('an agent renames, reconfigures, orders and removes database properties, and rows keep their choices', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Bugs' });
  await call('codex@test', 'db_property_add', {
    database,
    property: { name: 'Stage', type: 'select', settings: { options: ['Open', 'Closed'] } },
  });
  await call('codex@test', 'db_property_add', { database, property: { name: 'Notes', type: 'text' } });
  const {
    ids: [open, closed],
  } = await call('codex@test', 'db_rows_add', {
    database,
    rows: [
      { Name: 'Crash', Stage: 'Open', Notes: 'On save' },
      { Name: 'Typo', Stage: 'Closed' },
    ],
  });
  const props = async () => (await t.run(async (ctx: any) => ctx.db.get('databases', database))).properties;
  const row = async (id: string) => (await t.run(async (ctx: any) => ctx.db.get('databaseRows', id))).values;
  const stage = (await props()).find((p: any) => p.name === 'Stage');

  // Renamed, with Closed dropped and a new option added: Open keeps its id, so Crash keeps its choice.
  const renamed = await call('codex@test', 'db_property_update', {
    database,
    property: 'Stage',
    name: 'Status',
    settings: { options: ['Open', { name: 'Won’t fix', color: '#ef4444' }] },
  });
  const status = renamed.find((p: any) => p.id === stage.id);
  expect(status.name).toBe('Status');
  expect(status.settings.options.map((o: any) => o.name)).toEqual(['Open', 'Won’t fix']);
  expect(status.settings.options[0].id).toBe(stage.settings.options[0].id);
  expect(status.settings.options[1]).toMatchObject({ id: expect.stringMatching(/^o_/), color: '#ef4444' });
  expect((await row(open))[stage.id]).toBe(stage.settings.options[0].id);
  expect((await row(closed))[stage.id]).toBeNull();
  const [first] = (
    await call('codex@test', 'db_property_update', {
      database,
      property: 'Status',
      settings: { options: [{ id: status.settings.options[0].id, name: 'To do' }, 'Won’t fix'] },
    })
  ).find((p: any) => p.id === stage.id).settings.options;
  expect(first).toMatchObject({ id: stage.settings.options[0].id, name: 'To do' });
  await expect(
    call('codex@test', 'db_property_update', { database, property: 'Status', type: 'text' }),
  ).rejects.toThrow(/changed with db_property_convert/);
  await expect(call('codex@test', 'db_property_update', { database, property: 'Missing', name: 'X' })).rejects.toThrow(
    /No property Missing/,
  );

  const order = await call('codex@test', 'db_properties_order', { database, order: ['Notes', 'Name', 'Status'] });
  expect(order.map((p: any) => p.name)).toEqual(['Notes', 'Name', 'Status']);
  await expect(call('codex@test', 'db_properties_order', { database, order: ['Notes', 'Name'] })).rejects.toThrow(
    /every property once/,
  );
  await expect(call('codex@test', 'db_property_remove', { database, property: 'Name' })).rejects.toThrow(/title property/);
  const notes = (await props()).find((p: any) => p.name === 'Notes');
  expect((await call('codex@test', 'db_property_remove', { database, property: 'Notes' })).map((p: any) => p.name)).toEqual([
    'Name',
    'Status',
  ]);
  expect((await row(open))[notes.id]).toBeUndefined();

  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'comment', boards: 'edit', agents: 'edit' },
  });
  await expect(call('codex@test', 'db_property_update', { database, property: 'Status', name: 'S' })).rejects.toThrow(
    /edit access to docs/,
  );
});

test('an agent saves, changes and deletes database views, with properties by name, and keeps personal ones to itself', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Bugs' });
  await call('codex@test', 'db_property_add', {
    database,
    property: { name: 'Stage', type: 'select', settings: { options: ['Open', 'Closed'] } },
  });
  await call('codex@test', 'db_property_add', { database, property: { name: 'Due', type: 'date' } });
  const props = (await t.run(async (ctx: any) => ctx.db.get('databases', database))).properties;
  const id = (name: string) => props.find((p: any) => p.name === name).id;
  const open = props.find((p: any) => p.name === 'Stage').settings.options[0].id;

  const board = await call('codex@test', 'db_view_save', {
    database,
    name: 'Open by stage',
    type: 'board',
    filters: { property: 'Stage', op: 'equals', value: 'Open' },
    sorts: [{ property: 'Due', direction: 'asc' }],
    group_by: 'Stage',
    properties: ['Name', 'Due'],
    settings: { cardSize: 'large', dateProperty: 'Due' },
  });
  expect(board).toMatchObject({
    name: 'Open by stage',
    type: 'board',
    visibility: 'shared',
    config: {
      filters: { propertyId: id('Stage'), op: 'equals', value: open },
      sorts: [{ propertyId: id('Due'), direction: 'asc' }],
      groupBy: id('Stage'),
      visibleProperties: [id('Name'), id('Due')],
      settings: { cardSize: 'large', dateProperty: id('Due') },
    },
  });

  // A change keeps what it does not name, and null clears a setting.
  const changed = await call('codex@test', 'db_view_save', {
    database,
    view: 'open by stage',
    name: 'Open',
    group_by: null,
    settings: { cardSize: 'small' },
  });
  expect(changed.id).toBe(board.id);
  expect(changed.config.groupBy).toBeUndefined();
  expect(changed.config.sorts).toEqual([{ propertyId: id('Due'), direction: 'asc' }]);
  expect(changed.config.settings).toEqual({ cardSize: 'small', dateProperty: id('Due') });
  const app = await owner.query(api.databases.open, { databaseId: database });
  expect(app.views.find((v: any) => v._id === board.id)?.name).toBe('Open');

  await expect(call('codex@test', 'db_view_save', { database, type: 'map' })).rejects.toThrow(/one of table/);
  await expect(call('codex@test', 'db_view_save', { database, view: 'Nope' })).rejects.toThrow(/No view Nope/);
  await expect(call('codex@test', 'db_view_save', { database, group_by: 'Missing' })).rejects.toThrow(/No property Missing/);

  // With comment access a personal view is still the agent's to make and keep; a shared one is not.
  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'comment', boards: 'edit', agents: 'edit' },
  });
  const mine = await call('codex@test', 'db_view_save', { database, name: 'Mine', visibility: 'personal' });
  expect(mine.visibility).toBe('personal');
  const seen = async (person: string) =>
    (await call(person, 'db_schema', { database })).views.map((v: any) => v.name);
  expect(await seen('claude@test')).not.toContain('Mine');
  expect(await seen('codex@test')).toContain('Mine');
  await expect(call('codex@test', 'db_view_save', { database, view: 'Open', name: 'Closed' })).rejects.toThrow(
    /edit access to docs/,
  );
  await expect(call('codex@test', 'db_view_delete', { database, view: 'Open' })).rejects.toThrow(/edit access to docs/);
  expect(await call('codex@test', 'db_view_delete', { database, view: 'Mine' })).toEqual({ ok: true });
  expect(await seen('codex@test')).not.toContain('Mine');
  expect(await call('claude@test', 'db_view_delete', { database, view: 'Open' })).toEqual({ ok: true });
  const [last] = (await call('claude@test', 'db_schema', { database })).views;
  await expect(call('claude@test', 'db_view_delete', { database, view: last.id })).rejects.toThrow(/at least one shared view/);
});

test('an agent converts a property to a new type a page at a time, and can stop one part way', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Bugs' });
  await call('codex@test', 'db_property_add', { database, property: { name: 'Stage', type: 'text' } });
  await call('codex@test', 'db_rows_add', {
    database,
    rows: Array.from({ length: 150 }, (_, i) => ({ Name: `Bug ${i}`, Stage: i % 3 ? 'Open' : 'Stuck' })),
  });
  const schema = () => call('codex@test', 'db_schema', { database });
  const stage = async () => (await schema()).properties.find((p: any) => p.name === 'Stage');

  const first = await call('codex@test', 'db_property_convert', {
    database,
    property: 'Stage',
    type: 'select',
    settings: { options: ['Open', 'Closed'] },
  });
  expect(first).toMatchObject({ done: false, cursor: expect.any(String), batch_id: expect.any(String) });
  // While it goes, db_schema says where it is, and the database takes no other property change.
  expect((await schema()).conversion).toEqual({
    property: 'Stage',
    type: 'select',
    batch_id: first.batch_id,
    cursor: first.cursor,
  });
  await expect(call('codex@test', 'db_property_update', { database, property: 'Stage', name: 'S' })).rejects.toThrow(
    /conver/i,
  );
  await expect(
    call('codex@test', 'db_property_convert', { database, batch_id: 'another', cursor: first.cursor }),
  ).rejects.toThrow(/No such conversion/);
  const last = await call('codex@test', 'db_property_convert', { database, batch_id: first.batch_id, cursor: first.cursor });
  expect(last).toMatchObject({ done: true, cursor: null });
  // A value that matches no option is cleared.
  expect(first.cleared + last.cleared).toBe(50);
  expect((await stage()).type).toBe('select');
  expect((await schema()).conversion).toBeUndefined();
  const open = await call('codex@test', 'db_query', {
    database,
    filters: { property: 'Stage', op: 'equals', value: 'Open' },
    limit: 500,
  });
  expect(open.total).toBe(100);
  await expect(call('codex@test', 'db_property_convert', { database, property: 'Stage', type: 'select' })).rejects.toThrow(
    /select property already/,
  );

  // Stopped part way, it keeps its old type and every value.
  const partway = await call('codex@test', 'db_property_convert', { database, property: 'Stage', type: 'text' });
  expect(partway.done).toBe(false);
  expect(await call('codex@test', 'db_property_convert_cancel', { database })).toEqual({ ok: true, cancelled: true });
  expect((await stage()).type).toBe('select');
  expect((await schema()).conversion).toBeUndefined();
  expect((await call('codex@test', 'db_query', { database, filters: { property: 'Stage', op: 'equals', value: 'Open' } })).total).toBe(100);
  expect(await call('codex@test', 'db_property_convert_cancel', { database })).toEqual({ ok: true, cancelled: false });

  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'comment', boards: 'edit', agents: 'edit' },
  });
  await expect(call('codex@test', 'db_property_convert', { database, property: 'Stage', type: 'text' })).rejects.toThrow(
    /edit access to docs/,
  );
  await expect(call('codex@test', 'db_property_convert_cancel', { database })).rejects.toThrow(/edit access to docs/);
});

test("an agent adds files on a row's page to its files property, and only those", async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Bugs' });
  await call('codex@test', 'db_property_add', { database, property: { name: 'Screens', type: 'files' } });
  const {
    ids: [row, other],
  } = await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Crash' }, { Name: 'Typo' }] });

  // Without files it makes the row's page, the one place its files are uploaded to.
  const { pageId } = await call('codex@test', 'db_row_files', { database, row });
  expect((await t.run(async (ctx: any) => ctx.db.get('docs', pageId))).databaseRowId).toBe(row);
  expect((await call('codex@test', 'db_row_files', { database, row })).pageId).toBe(pageId);
  const { pageId: otherPage } = await call('codex@test', 'db_row_files', { database, row: other });

  const creator = await memberId('codex@test');
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { onnotice: () => {} });
  try {
    const attach = async (name: string, docId: string) => {
      await sql`insert into ${sql(t.schema)}.files(id, content, content_type, size) values (${name}, ${Buffer.from('img')}, 'image/png', 3)`;
      return t.run(async (ctx: any) => {
        const storageId = await recordUpload({
          path: name,
          store: 'postgres',
          key: name,
          workspaceId,
          owner: 'unused-owner',
          size: 3,
          sha256: 'test',
          contentType: 'image/png',
        });
        await ctx.db.insert('docMedia', {
          workspaceId,
          docId,
          storageId,
          name,
          size: 3,
          contentType: 'image/png',
          createdBy: creator,
        });
        return storageId;
      });
    };
    const first = await attach('agent-file-a', pageId);
    const second = await attach('agent-file-b', pageId);
    const elsewhere = await attach('agent-file-c', otherPage);
    expect(await call('codex@test', 'db_row_files', { database, row, property: 'Screens', files: [first] })).toMatchObject({
      batchId: expect.any(String),
    });
    await call('codex@test', 'db_row_files', { database, row, property: 'screens', files: [second, first] });
    const values = async () => (await t.run(async (ctx: any) => ctx.db.get('databaseRows', row))).values;
    const screens = (await t.run(async (ctx: any) => ctx.db.get('databases', database))).properties.find(
      (p: any) => p.name === 'Screens',
    ).id;
    expect((await values())[screens]).toEqual([first, second]);
    await expect(
      call('codex@test', 'db_row_files', { database, row, property: 'Screens', files: [elsewhere] }),
    ).rejects.toThrow(/Attach files to this row page first/);
    await expect(
      call('codex@test', 'db_row_files', { database, row, property: 'Name', files: [first] }),
    ).rejects.toThrow(/Choose a files property/);
    await expect(call('codex@test', 'db_row_files', { database, row: 'nope', property: 'Screens', files: [first] })).rejects.toThrow(
      /No such row/,
    );
    await owner.mutation(api.members.setAccess, {
      memberId: creator,
      perms: { chat: 'edit', issues: 'edit', docs: 'comment', boards: 'edit', agents: 'edit' },
    });
    // Making a row's page needs only view access, as opening the row does in the app; attaching needs edit.
    const [third] = (await owner.mutation(api.databases.rowsAdd, { databaseId: database, rows: [{}] })).ids as string[];
    expect((await call('codex@test', 'db_row_files', { database, row: third })).pageId).toEqual(expect.any(String));
    await expect(
      call('codex@test', 'db_row_files', { database, row, property: 'Screens', files: [first] }),
    ).rejects.toThrow(/edit access to docs/);
  } finally {
    await sql.end();
  }
});

test('an agent makes, changes and deletes a database form, which stays unpublished', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Leads' });
  await call('codex@test', 'db_property_add', { database, property: { name: 'Email', type: 'email' } });
  await call('codex@test', 'db_property_add', {
    database,
    property: { name: 'Stage', type: 'select', settings: { options: ['New', 'Called'] } },
  });
  await call('codex@test', 'db_property_add', { database, property: { name: 'Owner', type: 'person' } });

  const form = await call('codex@test', 'db_form_save', {
    database,
    name: 'Sign up',
    questions: ['Name', { property: 'email', label: 'Your email', required: true }],
    defaults: { Stage: 'New' },
    thank_you: 'Thanks, we will be in touch.',
    redirect: 'https://example.com/thanks',
  });
  expect(form).toMatchObject({
    name: 'Sign up',
    public: false,
    questions: [
      { property: 'Name', label: 'Name', help: '', required: false },
      { property: 'Email', label: 'Your email', help: '', required: true },
    ],
    defaults: { Stage: 'New' },
    thankYou: 'Thanks, we will be in touch.',
    redirect: 'https://example.com/thanks',
  });
  expect(await call('claude@test', 'db_forms', { database })).toEqual([form]);

  // A change replaces only what it gives, and null takes the redirect away.
  const changed = await call('codex@test', 'db_form_save', { database, form: 'sign up', name: 'Enquiries', redirect: null });
  expect(changed).toMatchObject({ id: form.id, name: 'Enquiries', questions: form.questions, defaults: { Stage: 'New' } });
  expect(changed.redirect).toBeUndefined();
  const actor = (await t.run(async (ctx: any) => ctx.db.get('databaseForms', form.id))).actorId;
  expect((await t.run(async (ctx: any) => ctx.db.get('members', actor))).name).toBe('Form: Enquiries');

  await expect(call('codex@test', 'db_form_save', { database, name: 'Empty' })).rejects.toThrow(/its questions/);
  await expect(call('codex@test', 'db_form_save', { database, name: 'X', questions: ['Missing'] })).rejects.toThrow(
    /No property Missing/,
  );
  await expect(call('codex@test', 'db_form_save', { database, name: 'X', questions: ['Owner'] })).rejects.toThrow(
    /Invalid form field/,
  );
  await expect(
    call('codex@test', 'db_form_save', { database, form: form.id, redirect: 'ftp://example.com' }),
  ).rejects.toThrow(/http or https/);
  await expect(call('codex@test', 'db_form_delete', { database, form: 'Nope' })).rejects.toThrow(/No form Nope/);

  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'comment', boards: 'edit', agents: 'edit' },
  });
  await expect(call('codex@test', 'db_form_delete', { database, form: form.id })).rejects.toThrow(/edit access to docs/);
  expect(await call('claude@test', 'db_form_delete', { database, form: 'Enquiries' })).toEqual({ ok: true });
  expect(await call('claude@test', 'db_forms', { database })).toEqual([]);
  expect((await t.run(async (ctx: any) => ctx.db.get('members', actor))).removed).toBe(true);
});

test('an agent removes an attachment from a document', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Launch plan' });
  await call('codex@test', 'doc_details', { id: docId });
  const agent = await memberId('codex@test');
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { onnotice: () => {} });
  try {
    const attach = async (name: string) => {
      await sql`insert into ${sql(t.schema)}.files(id, content, content_type, size) values (${name}, ${Buffer.from('pdf')}, 'application/pdf', 3)`;
      return t.run(async (ctx: any) => {
        const storageId = await recordUpload({
          path: name,
          store: 'postgres',
          key: name,
          workspaceId,
          owner: 'unused-owner',
          size: 3,
          sha256: 'test',
          contentType: 'application/pdf',
        });
        await ctx.db.insert('docMedia', {
          workspaceId,
          docId,
          storageId,
          name,
          size: 3,
          contentType: 'application/pdf',
          createdBy: agent,
        });
        return storageId;
      });
    };
    const claims = (storageId: string) =>
      t.run(async (ctx: any) =>
        ctx.db
          .query('docMedia')
          .withIndex('by_storageId', (q: any) => q.eq('storageId', storageId))
          .take(1),
      );
    const brief = await attach('doc-file-a');
    expect(await claims(brief)).toHaveLength(1);
    expect(await call('codex@test', 'doc_file_remove', { id: docId, storageId: brief })).toEqual({ ok: true, docId });
    expect(await claims(brief)).toEqual([]);
    await expect(call('codex@test', 'doc_file_remove', { id: docId, storageId: brief })).rejects.toThrow(
      /not attached to this page/,
    );
    await expect(call('codex@test', 'doc_file_remove', { id: docId, storageId: 'nope' })).rejects.toThrow(
      /not attached to this page/,
    );
    const kept = await attach('doc-file-b');
    // file_read normalises a storage id the same way: it used to throw on every call.
    expect(await call('claude@test', 'file_read', { storageId: kept })).toMatchObject({ url: expect.any(String) });
    await owner.mutation(api.members.setAccess, {
      memberId: agent,
      perms: { chat: 'edit', issues: 'edit', docs: 'comment', boards: 'edit', agents: 'edit' },
    });
    await expect(call('codex@test', 'doc_file_remove', { id: docId, storageId: kept })).rejects.toThrow(/edit access/i);
    expect(await claims(kept)).toHaveLength(1);
  } finally {
    await sql.end();
  }
});

test('an agent renames a project, changes its key, archives and restores it, with edit access to its issues', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const website = await owner.mutation(api.projects.create, { workspaceId, name: 'Website' });
  const taken = (await t.run(async (ctx: any) => await ctx.db.get('projects', website))).key;

  expect(
    await call('codex@test', 'project_update', {
      project: 'Launch',
      name: '  Launch 2027 ',
      key: 'l-27',
      color: '#4f46e5',
      description: 'The big one',
    }),
  ).toEqual({
    id: projectId,
    name: 'Launch 2027',
    key: 'L27',
    color: '#4f46e5',
    description: 'The big one',
    status: 'active',
  });
  await expect(call('codex@test', 'project_update', { project: 'L27', key: taken.toLowerCase() })).rejects.toThrow(
    `${taken} is already the key of Website`,
  );
  expect(await call('codex@test', 'project_update', { project: 'L27', status: 'archived' })).toMatchObject({
    status: 'archived',
  });
  expect(await call('codex@test', 'project_update', { project: projectId, status: 'active' })).toMatchObject({
    status: 'active',
  });

  await expect(call('codex@test', 'project_update', { project: 'L27' })).rejects.toThrow(/Give a name/);
  await expect(call('codex@test', 'project_update', { project: 'L27', name: '' })).rejects.toThrow(
    /Name cannot be empty/,
  );
  await expect(call('codex@test', 'project_update', { project: 'L27', key: '--' })).rejects.toThrow(/letter or digit/);
  await expect(call('codex@test', 'project_update', { project: 'L27', color: 'blue' })).rejects.toThrow(/hex value/);
  await expect(call('codex@test', 'project_update', { project: 'L27', status: 'gone' })).rejects.toThrow(
    /Invalid status/,
  );

  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'comment', docs: 'edit', boards: 'edit', agents: 'edit' },
  });
  await expect(call('codex@test', 'project_update', { project: 'L27', name: 'Mine now' })).rejects.toThrow(
    /cannot change this project/,
  );
  const elsewhere = await workspace(t, 'Priya', 'Private');
  const hidden = await elsewhere.owner.mutation(api.projects.create, {
    workspaceId: elsewhere.workspaceId,
    name: 'Secret',
  });
  await expect(call('claude@test', 'project_update', { project: hidden, name: 'Taken' })).rejects.toThrow(/No project/);
  const names = await t.run(async (ctx: any) => [
    (await ctx.db.get('projects', projectId)).name,
    (await ctx.db.get('projects', hidden)).name,
  ]);
  expect(names).toEqual(['Launch 2027', 'Secret']);
});

// Terra's first review of KOB-9 (27 Oct): each test failed before its fix.

test('a form takes the text the app takes, refuses what is not true, false or a number, and keeps what is left out', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Forms' });
  const form = await call('codex@test', 'db_form_save', {
    database,
    name: 'Sign up',
    questions: [{ property: 'Name', help: 'h'.repeat(250) }],
    thank_you: 't'.repeat(250),
    redirect: `https://example.com/${'r'.repeat(220)}`,
    daily_limit: 20,
  });
  expect(form.questions[0].help).toHaveLength(250);
  expect(form.thankYou).toHaveLength(250);
  await expect(
    call('codex@test', 'db_form_save', { database, name: 'X', questions: [{ property: 'Name', required: 'true' }] }),
  ).rejects.toThrow(/required must be true or false/);
  await expect(call('codex@test', 'db_form_save', { database, form: form.id, daily_limit: true })).rejects.toThrow(
    /daily_limit must be a number/,
  );
  const renamed = await call('codex@test', 'db_form_save', { database, form: form.id, name: 'Enquiries' });
  expect(renamed.dailyLimit).toBe(20);
});

test('an empty name or title becomes the default, as in the app, and a project is refused rather than cut', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const board = await owner.mutation(api.boards.create, { workspaceId, name: 'Board' });
  const doc = await owner.mutation(api.docs.create, { workspaceId, title: 'Document' });
  expect((await call('codex@test', 'board_update', { id: board, name: '' })).name).toBe('Untitled board');
  expect((await call('codex@test', 'doc_update', { id: doc, title: '' })).title).toBe('Untitled');

  const project = await owner.mutation(api.projects.create, { workspaceId, name: 'Project' });
  await expect(call('codex@test', 'project_update', { project, name: 'n'.repeat(81) })).rejects.toThrow(
    /name is 81 characters; the limit is 80/,
  );
  await expect(call('codex@test', 'project_update', { project, description: 'd'.repeat(2001) })).rejects.toThrow(
    /description is 2,001 characters; the limit is 2,000/,
  );
});

test('a database name over 200 characters is refused, for a person as for an agent', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Database' });
  await expect(owner.mutation(api.databases.update, { databaseId, name: 'n'.repeat(201) })).rejects.toThrow(
    /at most 200 characters/,
  );
  await owner.mutation(api.databases.update, { databaseId, name: `  ${'n'.repeat(200)}  ` });
  expect((await t.run(async (ctx: any) => ctx.db.get('databases', databaseId))).name).toBe('n'.repeat(200));
  await expect(call('codex@test', 'db_update', { database: databaseId, name: 'n'.repeat(201) })).rejects.toThrow(
    /at most 200 characters/,
  );
});

test('an agent archives, orders and restores rows as the app does, and changes nothing else in an archived one', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Rows' });
  const [row] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Row' }] })).ids;
  const get = () => t.run(async (ctx: any) => ctx.db.get('databaseRows', row));

  await call('codex@test', 'db_rows_update', { database, edits: [{ id: row, order: 123 }] });
  expect((await get()).order).toBe(123);
  await call('codex@test', 'db_rows_update', { database, edits: [{ id: row, archived: true }] });
  expect((await get()).archived).toBe(true);
  await expect(
    call('codex@test', 'db_rows_update', { database, edits: [{ id: row, values: { Name: 'Changed' } }] }),
  ).rejects.toThrow(/unavailable/);
  await call('codex@test', 'db_rows_update', { database, edits: [{ id: row, archived: false }] });
  expect((await get()).archived).toBe(false);
  await expect(call('codex@test', 'db_rows_update', { database, edits: [{ id: row, archived: 'no' }] })).rejects.toThrow(
    /archived must be true or false/,
  );
});

test('a form or view named by a name more than one has is refused, and nothing is deleted', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Ambiguous' });
  const data = {
    databaseId,
    name: 'Sign up',
    fields: [{ propertyId: 'title', label: 'Name', help: '', required: true }],
    defaults: {},
    thankYou: '',
  };
  const first = await owner.mutation(api.databaseForms.save, data);
  await owner.mutation(api.databaseForms.save, data);
  await expect(call('codex@test', 'db_form_delete', { database: databaseId, form: 'sign up' })).rejects.toThrow(
    /2 forms are called sign up\. Use its ID from db_forms/,
  );
  expect(await owner.query(api.databaseForms.list, { databaseId })).toHaveLength(2);
  expect(await call('codex@test', 'db_form_delete', { database: databaseId, form: first })).toEqual({ ok: true });

  await owner.mutation(api.databases.saveView, { databaseId, name: 'Table', type: 'table', config: {} });
  const views = async () => (await owner.query(api.databases.open, { databaseId })).views.length;
  const before = await views();
  await expect(call('codex@test', 'db_view_delete', { database: databaseId, view: 'Table' })).rejects.toThrow(
    /views are called Table/,
  );
  expect(await views()).toBe(before);
});

test('a conversion carries on only as it started: another property or type with its cursor is refused', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Conversion' });
  await call('codex@test', 'db_property_add', { database, property: { name: 'Stage', type: 'text' } });
  await call('codex@test', 'db_property_add', { database, property: { name: 'Other', type: 'text' } });
  await call('codex@test', 'db_rows_add', {
    database,
    rows: Array.from({ length: 101 }, (_, i) => ({ Name: `Row ${i}`, Stage: '10', Other: '20' })),
  });
  const first = await call('codex@test', 'db_property_convert', { database, property: 'Stage', type: 'number' });
  expect(first.done).toBe(false);
  const going = { database, cursor: first.cursor, batch_id: first.batch_id };
  await expect(call('codex@test', 'db_property_convert', { ...going, property: 'Other', type: 'checkbox' })).rejects.toThrow(
    /makes Stage a number property\. Carry it on with only its cursor and batch_id/,
  );
  await expect(call('codex@test', 'db_property_convert', { ...going, type: 'number' })).rejects.toThrow(/Carry it on/);
  // The same call again, with its cursor, carries on.
  const last = await call('codex@test', 'db_property_convert', { ...going, property: 'Stage', type: 'number' });
  expect(last.done).toBe(true);
  const types = Object.fromEntries((await call('codex@test', 'db_schema', { database })).properties.map((p: any) => [p.name, p.type]));
  expect(types).toMatchObject({ Stage: 'number', Other: 'text' });
});

test('a message an agent cannot see is gone to it, before anything says whose it is', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Private' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Restricted' });
  const channelId = await owner.mutation(api.channels.create, { workspaceId, projectId, folderId, name: 'private' });
  const message = await owner.mutation(api.messages.send, { channelId, body: 'Only for some' });
  await owner.mutation(api.folders.setAccess, { folderId, members: [] });
  await call('codex@test', 'checkin');
  await expect(call('codex@test', 'message_edit', { id: message, text: 'Changed' })).rejects.toThrow(/That message is gone/);
});

test("db_row_files checks the property before the page is made, so a refused upload leaves nothing behind", async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Files' });
  const [row] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Row' }] })).ids;
  await expect(call('codex@test', 'db_row_files', { database, row, property: 'Name' })).rejects.toThrow(
    /Choose a files property/,
  );
  expect((await t.run(async (ctx: any) => ctx.db.get('databaseRows', row))).pageId).toBeUndefined();
});

test('a confirmed archive takes only the sub-items the preview saw, says which, and a restore brings back the row alone', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Tasks' });
  const parents = (await call('codex@test', 'db_rows_add', { database, rows: Array.from({ length: 51 }, (_, i) => ({ Name: `Parent ${i}` })) })).ids;
  const [child, late] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Child' }, { Name: 'Late' }] })).ids;
  await owner.mutation(api.databaseSubitems.setParent, { databaseId: database, rowId: child, parentId: parents[0] });
  const update = { database, edits: parents.map((id: string) => ({ id, archived: true, archive_children: true })) };
  const row = (id: string) => t.run(async (ctx: any) => ctx.db.get('databaseRows', id));

  // A row put under a selected parent after the preview was never shown, so the confirmation fails.
  let preview = await call('codex@test', 'db_rows_update', update);
  expect(preview).toMatchObject({ dryRun: true, count: 51 });
  await owner.mutation(api.databaseSubitems.setParent, { databaseId: database, rowId: late, parentId: parents[0] });
  await expect(call('codex@test', 'db_rows_update', { ...update, confirmation: preview.confirmation })).rejects.toThrow(
    /Rows changed after the preview/,
  );
  expect((await row(late)).archived).toBe(false);

  preview = await call('codex@test', 'db_rows_update', update);
  const done = await call('codex@test', 'db_rows_update', { ...update, confirmation: preview.confirmation });
  expect(done.updated).toBe(51);
  expect([...done.archivedSubitems].sort()).toEqual([child, late].sort());
  expect((await row(late)).archived).toBe(true);

  await expect(
    call('codex@test', 'db_rows_update', { database, edits: [{ id: parents[0], archived: false, archive_children: true }] }),
  ).rejects.toThrow(/archive_children goes with archived: true/);
  await call('codex@test', 'db_rows_update', { database, edits: [{ id: parents[0], archived: false }] });
  expect((await row(parents[0])).archived).toBe(false);
  expect((await row(child)).archived).toBe(true);
  await call('codex@test', 'db_rows_update', { database, edits: [{ id: child, archived: false }] });
  expect((await row(child)).archived).toBe(false);
  await expect(
    call('codex@test', 'db_rows_update', { database, row_ids: [child], values: {}, dry_run: 'true' }),
  ).rejects.toThrow(/dry_run must be true or false/);
});

test('a viewer makes a row page, and a formula is filtered on once a query prepares it, as the app does', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Scores' });
  await call('codex@test', 'db_property_add', { database, property: { id: 'points', name: 'Points', type: 'number' } });
  await call('codex@test', 'db_property_add', {
    database,
    property: { name: 'Double', type: 'formula', settings: { formula: { expression: 'prop("Points") * 2', resultType: 'number' } } },
  });
  const [low, high] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Low', Points: 1 }, { Name: 'High', Points: 5 }] })).ids;
  const filter = { database, filters: { property: 'Double', op: 'gt', value: 4 } };
  await expect(call('codex@test', 'db_query', filter)).rejects.toThrow(/Double must be stored before a query can use it\. Call db_query again with prepare: true/);
  expect((await call('codex@test', 'db_query', { ...filter, prepare: true })).rows.map((r: any) => r.id)).toEqual([high]);
  // Stored now, the same query works without prepare.
  expect((await call('codex@test', 'db_query', filter)).rows.map((r: any) => r.id)).toEqual([high]);

  await owner.mutation(api.members.setAccess, {
    memberId: await memberId('codex@test'),
    perms: { chat: 'edit', issues: 'edit', docs: 'view', boards: 'edit', agents: 'edit' },
  });
  expect((await call('codex@test', 'db_row_files', { database, row: low })).pageId).toEqual(expect.any(String));
  await expect(call('codex@test', 'db_rows_update', { database, row_ids: [low], values: { Points: 2 } })).rejects.toThrow(
    /edit access to docs/,
  );
});

test('an agent sets view widths, board wrapping, a card’s place in its column and an inbox item back to open', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Widths' });
  const view = await call('codex@test', 'db_view_save', { database, name: 'Wide', widths: { Name: 350 } });
  expect(view.config.widths).toEqual({ title: 350 });
  expect((await call('codex@test', 'db_view_save', { database, view: view.id, widths: { Name: null } })).config.widths).toEqual({});
  await expect(call('codex@test', 'db_view_save', { database, view: view.id, widths: { Name: 20 } })).rejects.toThrow(
    /Invalid column width/,
  );

  const board = await owner.mutation(api.boards.create, { workspaceId, name: 'Map' });
  await call('codex@test', 'board_edit', { id: board, edits: [{ op: 'board', wrap: false, overlap: true }] });
  // Agents append ops, as the canvas does; the next browser to open the board folds them in.
  const written = await t.run(async (ctx: any) =>
    ctx.db.query('boardOps').withIndex('by_boardId', (q: any) => q.eq('boardId', board)).take(10),
  );
  expect(written.map((o: any) => JSON.parse(o.op))).toEqual([{ type: 'setBoard', patch: { wrap: false, push: false } }]);
  expect(JSON.parse(written[0].inv)).toMatchObject({ type: 'setBoard' });
  await expect(call('codex@test', 'board_edit', { id: board, edits: [{ op: 'board' }] })).rejects.toThrow(
    /give wrap, overlap or both/,
  );

  await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const key: Record<string, string> = {};
  for (const title of ['First', 'Second', 'Third'])
    key[title] = (await call('codex@test', 'issue_add', { project: 'Launch', title }))[0].key;
  const order = () =>
    t.run(async (ctx: any) =>
      (await ctx.db.query('issues').collect()).sort((x: any, y: any) => x.rank - y.rank).map((i: any) => i.title),
    );
  const [top, middle, bottom] = await order();
  await call('codex@test', 'issue_update', { id: key[bottom], before: key[top] });
  expect(await order()).toEqual([bottom, top, middle]);
  await call('codex@test', 'issue_update', { id: key[bottom], after: key[middle] });
  expect(await order()).toEqual([top, middle, bottom]);
  await expect(
    call('codex@test', 'issue_update', { id: key[bottom], after: key[top], before: key[middle] }),
  ).rejects.toThrow(/after or before, not both/);
  await call('codex@test', 'issue_update', { id: key[top], status: 'done' });
  await expect(call('codex@test', 'issue_update', { id: key[bottom], after: key[top] })).rejects.toThrow(
    /in another column/,
  );

  const agent = await memberId('codex@test');
  const notice = await t.run(async (ctx: any) =>
    ctx.db.insert('notifications', { workspaceId, recipientId: agent, kind: 'mention', title: 'You were mentioned' }),
  );
  await call('codex@test', 'done', { id: notice });
  expect((await t.run(async (ctx: any) => ctx.db.get('notifications', notice))).doneAt).toBeGreaterThan(0);
  await call('codex@test', 'done', { id: notice, done: false });
  expect((await t.run(async (ctx: any) => ctx.db.get('notifications', notice))).doneAt).toBeUndefined();
});

test('null, the wrong type and an over-long value are refused before anything changes, and nothing is cut', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const board = await owner.mutation(api.boards.create, { workspaceId, name: 'Board' });
  const doc = await owner.mutation(api.docs.create, { workspaceId, title: 'Document' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Project' });
  await call('codex@test', 'project_update', { project: projectId, description: 'Kept' });
  await expect(call('codex@test', 'board_update', { id: board, name: null })).rejects.toThrow(/name must be text/);
  await expect(call('codex@test', 'doc_update', { id: doc, title: null })).rejects.toThrow(/title must be text/);
  await expect(call('codex@test', 'project_update', { project: projectId, description: null })).rejects.toThrow(
    /description must be text/,
  );
  await expect(call('codex@test', 'project_update', { project: projectId, key: 'LAUNCH2026' })).rejects.toThrow(
    /key has more than 5 letters and digits/,
  );
  const project = await t.run(async (ctx: any) => ctx.db.get('projects', projectId));
  expect(project).toMatchObject({ name: 'Project', description: 'Kept' });
  expect((await call('codex@test', 'project_update', { project: projectId, key: 'ln-26' })).key).toBe('LN26');

  await call('codex@test', 'folder_add', { project: 'Project', name: 'Plans' });
  await call('codex@test', 'folder_add', { project: 'Project', name: 'Archive' });
  await expect(
    call('codex@test', 'folder_update', { project: 'Project', folder: 'Plans', name: '', parent: 'Archive' }),
  ).rejects.toThrow(/Give the folder a name/);
  expect((await call('codex@test', 'folders', { project: 'Project' })).map((f: any) => f.path).sort()).toEqual(['Archive', 'Plans']);

  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Database' });
  await expect(call('codex@test', 'db_view_save', { database, name: 'v'.repeat(150) })).rejects.toThrow(
    /A view name is at most 100 characters; this one is 150/,
  );
  await expect(call('codex@test', 'db_view_save', { database, name: 'Frozen', frozen: true })).rejects.toThrow(
    /frozen must be a number/,
  );
  // The app's limits, counted as the app counts them.
  expect((await call('codex@test', 'db_update', { database, name: `  ${'n'.repeat(200)}  ` })).name).toBe('n'.repeat(200));
  await expect(call('codex@test', 'db_update', { database, description: 'd'.repeat(5001) })).rejects.toThrow(
    /description is at most 5000 characters/,
  );
  await expect(owner.mutation(api.databases.update, { databaseId: database, description: 'd'.repeat(5001) })).rejects.toThrow(
    /description is at most 5000 characters/,
  );
  const [rowId] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Row' }] })).ids;
  const { pageId } = await call('codex@test', 'db_row_files', { database, row: rowId });
  const long = 'r'.repeat(300);
  expect((await call('codex@test', 'doc_update', { id: pageId, title: long })).title).toBe(long);
  const title = (await t.run(async (ctx: any) => ctx.db.get('databases', database))).properties.find((p: any) => p.type === 'title').id;
  expect((await t.run(async (ctx: any) => ctx.db.get('databaseRows', rowId))).values[title]).toBe(long);
});

test('rows named by ID change in the order given, and a misspelt field or a dry run with a confirmation is refused', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Tasks' });
  const row = (id: string) => t.run(async (ctx: any) => ctx.db.get('databaseRows', id));
  const family = async () => {
    const [parent, child] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Parent' }, { Name: 'Child' }] })).ids;
    await owner.mutation(api.databaseSubitems.setParent, { databaseId: database, rowId: child, parentId: parent });
    return { parent, child };
  };
  // The child, then its parent, as a person would one at a time: the child stays under it.
  let { parent, child } = await family();
  const childFirst = (children: boolean) => ({
    database,
    edits: [
      { id: child, archived: true, archive_children: children },
      { id: parent, archived: true, archive_children: children },
    ],
  });
  await call('codex@test', 'db_rows_update', childFirst(false));
  expect(await row(child)).toMatchObject({ archived: true, parentId: parent });
  ({ parent, child } = await family());
  await call('codex@test', 'db_rows_update', childFirst(true));
  expect(await row(child)).toMatchObject({ archived: true, parentId: parent });
  expect((await row(parent)).archived).toBe(true);

  ({ parent, child } = await family());
  await expect(
    call('codex@test', 'db_rows_update', { database, edits: [{ id: child, archive: true }] }),
  ).rejects.toThrow(/An edit takes id, values, order, archived, archive_children; not archive/);
  await expect(
    call('codex@test', 'db_form_save', { database, name: 'Intake', questions: [{ property: 'Name', requred: true }] }),
  ).rejects.toThrow(/A question takes property, label, help, required; not requred/);
  expect(await call('codex@test', 'db_forms', { database })).toEqual([]);
  await expect(
    call('codex@test', 'db_rows_update', { database, row_ids: [child], values: { Name: 'X' }, dry_run: true, confirmation: 'x' }),
  ).rejects.toThrow(/dry_run previews and confirmation applies/);
  expect((await row(child)).archived).toBe(false);
});

test('null is never a default, nothing is cut, and the app and an agent hold the same limits', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  const board = await owner.mutation(api.boards.create, { workspaceId, name: 'Board' });
  const doc = await owner.mutation(api.docs.create, { workspaceId, title: 'Document' });
  await expect(call('codex@test', 'board_update', { id: board, name: 'Renamed', archived: null })).rejects.toThrow(
    /archived must be true or false; got null/,
  );
  expect((await t.run(async (ctx: any) => ctx.db.get('boards', board))).name).toBe('Board');
  await expect(call('codex@test', 'doc_update', { id: doc, title: 'Renamed', archived: null })).rejects.toThrow(
    /archived must be true or false; got null/,
  );
  expect((await t.run(async (ctx: any) => ctx.db.get('docs', doc))).title).toBe('Document');

  await call('codex@test', 'checkin');
  const agent = await memberId('codex@test');
  const notice = (title: string) =>
    t.run(async (ctx: any) => ctx.db.insert('notifications', { workspaceId, recipientId: agent, kind: 'mention', title }));
  const one = await notice('One');
  await expect(call('codex@test', 'done', { id: one, done: null })).rejects.toThrow(/done must be true or false; got null/);
  expect((await t.run(async (ctx: any) => ctx.db.get('notifications', one))).doneAt).toBeUndefined();
  // Many at once, as the app's "mark all done": only the agent's own open items move.
  const two = await notice('Two');
  const rohits = await t.run(async (ctx: any) =>
    ctx.db.insert('notifications', { workspaceId, recipientId: await memberId('Rohit'), kind: 'mention', title: 'Not yours' }),
  );
  expect(await call('codex@test', 'done', { ids: [one, two, rohits] })).toEqual({ ok: true, done: 2 });
  expect((await t.run(async (ctx: any) => ctx.db.get('notifications', rohits))).doneAt).toBeUndefined();
  // done: false puts several back, as the app's Done tab does (KOB-52): only the agent's own done items move.
  expect(await call('codex@test', 'done', { ids: [one, two, rohits], done: false })).toEqual({ ok: true, reopened: 2 });
  expect((await t.run(async (ctx: any) => ctx.db.get('notifications', two))).doneAt).toBeUndefined();
  await expect(call('codex@test', 'done', { ids: Array(201).fill(one) })).rejects.toThrow(/At most 200 items at once/);

  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Project' });
  await expect(
    call('codex@test', 'project_update', { project: projectId, description: `${' '.repeat(2000)}Plan` }),
  ).rejects.toThrow(/description is 2,004 characters; the limit is 2,000/);
  await expect(call('codex@test', 'project_update', { project: projectId, key: 'Straße' })).rejects.toThrow(
    /key has more than 5 letters and digits/,
  );
  expect((await t.run(async (ctx: any) => ctx.db.get('projects', projectId))).description).toBeUndefined();

  // A message is trimmed before its limit counts, as in the app.
  const posted = await call('codex@test', 'post', { text: 'Draft' });
  expect(await call('codex@test', 'message_edit', { id: posted.id, text: `  ${'m'.repeat(20000)}  ` })).toEqual({ ok: true });
  // The icon limit is the app's too.
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Database' });
  await expect(call('codex@test', 'db_update', { database, icon: 'i'.repeat(33) })).rejects.toThrow(
    /A database icon is at most 32 characters/,
  );
  await expect(owner.mutation(api.databases.update, { databaseId: database, icon: 'i'.repeat(33) })).rejects.toThrow(
    /A database icon is at most 32 characters/,
  );
});

test('db_list finds every database it may show, however many archived ones come first', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const first = await owner.mutation(api.databases.create, { workspaceId, name: 'First' });
  await t.run(async (ctx: any) => {
    const { _id: _, _creationTime: __, ...copy } = await ctx.db.get('databases', first);
    for (let i = 0; i < 1000; i++) await ctx.db.insert('databases', { ...copy, name: `Old ${i}`, archived: true });
  });
  const last = await owner.mutation(api.databases.create, { workspaceId, name: 'Last' });
  expect((await call('codex@test', 'db_list')).map((d: any) => d.id)).toEqual([first, last]);

  // It reads at most 5000, and says so rather than leave one out.
  await t.run(async (ctx: any) => {
    const { _id: _, _creationTime: __, ...copy } = await ctx.db.get('databases', first);
    for (let i = 0; i < 4000; i++) await ctx.db.insert('databases', { ...copy, name: `Older ${i}`, archived: true });
  });
  await expect(call('codex@test', 'db_list')).rejects.toThrow(/too many databases here to list them all at once/);
});

test('a run from a channel in a project being deleted for good cannot be cancelled by its id', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  await call('claude@test', 'checkin');
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Going' });
  const channelId = await owner.mutation(api.channels.create, { workspaceId, projectId, name: 'plans' });
  const run = await owner.action(api.runs.start, { agentId: await memberId('claude@test'), prompt: 'Plan it', channelId });
  await t.run(async (ctx: any) => ctx.db.patch('projects', projectId, { deletingAt: Date.now() }));
  expect((await call('codex@test', 'runs')).map((r: any) => r.id)).not.toContain(run);
  await expect(call('codex@test', 'run_cancel', { id: run })).rejects.toThrow(/No such run/);
  expect((await t.run(async (ctx: any) => ctx.db.get('runs', run))).status).toBe('queued');
});

test('runs an agent cannot see never push one it can out of its list', async () => {
  const t = setup();
  const { owner, workspaceId, call, memberId } = await workspace(t, 'Rohit', 'KRNL');
  await call('claude@test', 'checkin');
  await call('codex@test', 'checkin');
  const runner = await memberId('claude@test');
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const shut = await owner.mutation(api.folders.create, { projectId, name: 'Private' });
  await owner.mutation(api.folders.setAccess, { folderId: shut, members: [await memberId('Rohit'), runner] });
  const seen = await owner.action(api.runs.start, { agentId: runner, prompt: 'Open to all', projectId });
  const hidden = await owner.mutation(api.issues.create, { projectId, folderId: shut, title: 'Private work' });
  for (let i = 0; i < 21; i++)
    await owner.action(api.runs.start, { agentId: runner, prompt: `Private ${i}`, projectId, issueId: hidden.id });
  const listed = (await call('codex@test', 'runs')).map((r: any) => r.id);
  expect(listed).toEqual([seen]);
});

test('a field a tool does not take is refused over HTTP as over MCP, before anything changes', async () => {
  const t = setup();
  const { owner, workspaceId, tokenHash } = await workspace(t, 'Rohit', 'KRNL');
  const send = (action: string, args: object) =>
    t.action(internal.agentDispatch.dispatch, { tokenHash, agent: 'codex@test', action, args }) as Promise<any>;
  const id = await owner.mutation(api.boards.create, { workspaceId, name: 'Before' });

  expect(await send('board_update', { id, name: 'After', archive: true })).toEqual({
    error: { code: 'bad_request', message: expect.stringMatching(/^board_update does not take "archive"\. It takes: id, project, name, archived\.$/) },
    status: 400,
  });
  expect(await t.run(async (ctx: any) => ctx.db.get('boards', id))).toMatchObject({ name: 'Before' });
  expect(await send('board_update', { id, name: 'After', archived: true })).toMatchObject({ result: { name: 'After', archived: true } });
  // What kits already installed send by themselves still goes through, and so do the runner's own actions.
  expect(await send('messages', { limit: 5, max_text: 2000 })).toHaveProperty('result');
  expect(await send('checkin', { doing: 'runner check' })).toHaveProperty('result');
});

test('what only the Rust core does is refused by name over HTTP, before anything changes (shared/coreOnlyTools.ts)', async () => {
  const t = setup();
  const { owner, workspaceId, tokenHash, call } = await workspace(t, 'Rohit', 'KRNL');
  const send = (action: string, args: object) =>
    t.action(internal.agentDispatch.dispatch, { tokenHash, agent: 'codex@test', action, args }) as Promise<any>;
  const refused = (message: RegExp) => ({ error: { code: 'bad_request', message: expect.stringMatching(message) }, status: 400 });
  await call('codex@test', 'checkin', { doing: 'core-only check' });

  // A retried post with a dedupe key would post twice here, so it is refused and nothing is posted.
  expect(await send('post', { text: 'Once only', dedupe_key: 'k1' })).toEqual(
    refused(/^post does not take "dedupe_key"\. It takes: .*This server does not have "dedupe_key" yet: only the KRNL OS core does\. Nothing was done\.$/),
  );
  const feed = await call('codex@test', 'messages', { limit: 20 });
  expect(JSON.stringify(feed)).not.toContain('Once only');

  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Leads' });
  await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Acme' }] });
  const [row] = (await call('codex@test', 'db_query', { database })).rows;
  expect(await send('db_rows_add', { database, rows: [{ Name: 'Beta' }], by_id: true })).toEqual(refused(/"by_id" yet: only the KRNL OS core/));
  for (const guard of [{ schema_hash: 'abc' }, { by_id: true }])
    expect(await send('db_rows_update', { database, row_ids: [row.id], values: { Name: 'Changed' }, ...guard })).toEqual(
      refused(/only the KRNL OS core does/),
    );
  // A precondition on one edit is refused by the edit's own check.
  expect(
    await send('db_rows_update', { database, edits: [{ id: row.id, values: { Name: 'Changed' }, expect: { Name: 'Acme' } }] }),
  ).toEqual(refused(/An edit takes id, values, order, archived, archive_children; not expect/));
  expect((await call('codex@test', 'db_query', { database })).rows.map((r: any) => r.values.Name)).toEqual(['Acme']);

  for (const action of ['ui_page_create', 'ui_page_list', 'template_install', 'agent_wake'])
    expect(await send(action, {})).toEqual(refused(new RegExp(`^${action} is not on this server yet: only the KRNL OS core has it\\.`)));
});

test('a template name, a conversion and an icon take what the app takes, and refuse what it refuses', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Bugs' });

  // A name is trimmed before its 100 characters are counted, as databaseTemplates.save counts them.
  const pad = ' '.repeat(110);
  const { id: template } = await call('codex@test', 'db_template_save', { database, name: `${pad}From app${pad}` });
  expect(await t.run(async (ctx: any) => ctx.db.get('databaseTemplates', template))).toMatchObject({ name: 'From app' });

  // A conversion asked for again as it started carries on: its options keep the ids they were given.
  await call('codex@test', 'db_property_add', { database, property: { name: 'Stage', type: 'text' } });
  await call('codex@test', 'db_rows_add', { database, rows: Array.from({ length: 101 }, (_, i) => ({ Name: `Bug ${i}`, Stage: 'Open' })) });
  const conversion = () => t.run(async (ctx: any) => (await ctx.db.get('databases', database)).conversion);
  await expect(
    call('codex@test', 'db_property_convert', { database, property: 'Stage', type: 'select', batch_id: false }),
  ).rejects.toThrow(/batch_id carries on a conversion with its cursor/);
  expect(await conversion() ?? null).toBeNull();
  const asked = { database, property: 'Stage', type: 'select', settings: { options: ['Open', 'Closed'] } };
  const first = await call('codex@test', 'db_property_convert', asked);
  expect(first.done).toBe(false);
  expect(await call('codex@test', 'db_property_convert', { ...asked, cursor: first.cursor, batch_id: first.batch_id })).toMatchObject({ done: true });
  expect(await conversion() ?? null).toBeNull();

  // One icon limit for pages and databases, for a person and an agent, and an empty icon is kept as the app keeps it.
  const page = await owner.mutation(api.docs.create, { workspaceId, title: 'Plan' });
  await expect(owner.mutation(api.docs.update, { docId: page, icon: 'x'.repeat(33) })).rejects.toThrow(/at most 32 characters/);
  await expect(call('codex@test', 'doc_update', { id: page, icon: 'x'.repeat(33) })).rejects.toThrow(/at most 32 characters/);
  expect(await call('codex@test', 'doc_update', { id: page, icon: '' })).toMatchObject({ icon: '' });
  expect(await t.run(async (ctx: any) => ctx.db.get('docs', page))).toMatchObject({ icon: '' });
});

test('a misspelt or impossible setting or option is refused, for a person as for an agent', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Bugs' });
  await call('codex@test', 'db_property_add', { database, property: { name: 'Stage', type: 'status', settings: { options: ['Open'] } } });

  await expect(call('codex@test', 'db_view_save', { database, name: 'Cards', type: 'gallery', settings: { cardSize: 'giant' } })).rejects.toThrow(/Invalid card size/);
  await expect(
    owner.mutation(api.databases.saveView, { databaseId: database, name: 'Cards', type: 'gallery', config: { settings: { cardSize: 'giant' } } }),
  ).rejects.toThrow(/Invalid card size/);
  await expect(call('codex@test', 'db_view_save', { database, name: 'Cards', type: 'gallery', settings: { cardsize: 'small' } })).rejects.toThrow(
    /settings takes .*cardSize.*; not cardsize/,
  );
  await expect(call('codex@test', 'db_view_save', { database, name: 'Month', type: 'calendar', settings: { calendarMode: 'year' } })).rejects.toThrow(/Invalid calendar mode/);
  expect(await call('codex@test', 'db_view_save', { database, name: 'Cards', type: 'gallery', settings: { cardSize: 'small' } })).toHaveProperty('id');

  await expect(
    call('codex@test', 'db_property_update', { database, property: 'Stage', settings: { options: ['Open', { name: 'Shipped', gruop: 'done' }] } }),
  ).rejects.toThrow(/An option takes id, name, color, group; not gruop/);
  await expect(
    call('codex@test', 'db_property_add', { database, property: { name: 'Kind', type: 'select', settings: { options: [{ name: 'Bug', colour: 'red' }] } } }),
  ).rejects.toThrow(/An option takes id, name, color, group; not colour/);
  await call('codex@test', 'db_property_update', { database, property: 'Stage', settings: { options: ['Open', { name: 'Shipped', group: 'done' }] } });
  const stage = (await call('codex@test', 'db_schema', { database })).properties.find((p: any) => p.name === 'Stage');
  expect(stage.settings.options.map((o: any) => [o.name, o.group])).toEqual([['Open', 'todo'], ['Shipped', 'done']]);
});

test('an agent files a database in a folder of its project and takes it out, as a person moves one', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const folder = await call('codex@test', 'folder_add', { project: 'Launch', name: 'Research' });
  const database = await owner.mutation(api.databases.create, { workspaceId, projectId, name: 'Venues' });
  const filed = async () => (await t.run(async (ctx: any) => ctx.db.get('databases', database))).folderId;

  expect(await call('codex@test', 'file', { database, folder: 'Research' })).toEqual({ ok: true, database, folder: 'Research' });
  expect(await filed()).toBe(folder.id);
  await call('codex@test', 'file', { database, folder: '' });
  expect(await filed()).toBeUndefined();

  const elsewhere = await workspace(t, 'Priya', 'Private');
  const hidden = await elsewhere.owner.mutation(api.databases.create, { workspaceId: elsewhere.workspaceId, name: 'Private' });
  await expect(call('codex@test', 'file', { database: hidden, folder: '' })).rejects.toThrow(/No such database/);
});

test('rows are chosen one way at a time, and per-row edits carry their own values', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Tasks' });
  const [one, two] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'One' }, { Name: 'Two' }] })).ids;
  const name = async (id: string) => (await t.run(async (ctx: any) => ctx.db.get('databaseRows', id))).values;

  await expect(
    call('codex@test', 'db_rows_update', { database, row_ids: [one], filters: { property: 'Name', op: 'equals', value: 'Two' }, values: { Name: 'Changed' } }),
  ).rejects.toThrow(/Choose rows with one of edits, row_ids or filters; not row_ids and filters/);
  await expect(
    call('codex@test', 'db_rows_update', { database, edits: [{ id: two, values: { Name: 'Changed' } }], row_ids: [two] }),
  ).rejects.toThrow(/not edits and row_ids/);
  await expect(
    call('codex@test', 'db_rows_update', { database, edits: [{ id: two, archived: true }], values: { Name: 'Changed' } }),
  ).rejects.toThrow(/Each edit has its own values/);
  expect(JSON.stringify([await name(one), await name(two)])).not.toContain('Changed');
});

test('a misspelt property setting, a second thing to file, an option id another has and a project that is not text are refused', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Bugs' });
  const schema = async () => (await call('codex@test', 'db_schema', { database })).properties;
  const before = await schema();

  // Every key of a property and its settings is one the app reads, nested ones too.
  await expect(call('codex@test', 'db_property_add', { database, property: { name: 'Score', type: 'number', settings: { minn: 0 } } })).rejects.toThrow(
    /settings takes .*min.*; not minn/,
  );
  await expect(
    call('codex@test', 'db_property_add', { database, property: { name: 'Total', type: 'formula', settings: { formula: { expresion: '1', resultType: 'number' } } } }),
  ).rejects.toThrow(/settings.formula takes expression, resultType, bindings, relatedBindings; not expresion/);
  await expect(call('codex@test', 'db_property_add', { database, property: { name: 'Notes', type: 'text', setings: {} } })).rejects.toThrow(
    /A property takes id, name, type, settings; not setings/,
  );
  expect(await schema()).toEqual(before);
  await call('codex@test', 'db_property_add', { database, property: { name: 'Stage', type: 'status', settings: { options: ['Open'], pinned: true } } });
  await expect(call('codex@test', 'db_property_update', { database, property: 'Stage', settings: { hideWhenEmty: false } })).rejects.toThrow(/not hideWhenEmty/);
  // A flag is true or false, for a person as for an agent: the text "false" read as true.
  await expect(call('codex@test', 'db_property_update', { database, property: 'Stage', settings: { hideWhenEmpty: 'false' } })).rejects.toThrow(
    /hideWhenEmpty is true or false/,
  );
  await expect(call('codex@test', 'db_property_add', { database, property: { name: 'Due', type: 'date', settings: { relative: 'false' } } })).rejects.toThrow(
    /relative is true or false/,
  );
  await expect(
    owner.mutation(api.databases.properties, {
      databaseId: database,
      properties: [...(await schema()).map((p: any) => (p.name === 'Stage' ? { ...p, settings: { ...p.settings, pinned: 1 } } : p))],
    }),
  ).rejects.toThrow(/pinned is true or false/);
  await expect(
    call('codex@test', 'db_property_add', { database, property: { name: 'Total', type: 'formula', settings: { formula: { expression: '1', resultType: 'number', bindings: { x: 5 } } } } }),
  ).rejects.toThrow(/Total: formula.bindings maps names to property IDs, each as text/);
  expect(await call('codex@test', 'db_property_update', { database, property: 'Stage', settings: { hideWhenEmpty: false } })).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'Stage', settings: expect.objectContaining({ hideWhenEmpty: false, pinned: true }) })]),
  );

  // An id that names no option, given with a name another option has, is refused rather than read as that one.
  const open = (await schema()).find((p: any) => p.name === 'Stage').settings.options[0].id;
  await expect(call('codex@test', 'db_property_update', { database, property: 'Stage', settings: { options: [{ id: 'o_mine', name: 'Open' }] } })).rejects.toThrow(
    `The option Open has the id ${open}, not o_mine`,
  );
  await call('codex@test', 'db_property_add', { database, property: { name: 'Kind', type: 'text' } });
  await call('codex@test', 'db_rows_add', { database, rows: Array.from({ length: 101 }, (_, i) => ({ Name: `Bug ${i}`, Kind: 'Crash' })) });
  const asked = { database, property: 'Kind', type: 'select', settings: { options: ['Crash'] } };
  const first = await call('codex@test', 'db_property_convert', asked);
  await expect(
    call('codex@test', 'db_property_convert', { ...asked, settings: { options: [{ id: 'o_mine', name: 'Crash' }] }, cursor: first.cursor, batch_id: first.batch_id }),
  ).rejects.toThrow(/The option Crash has the id .*, not o_mine/);
  expect(await call('codex@test', 'db_property_convert', { ...asked, cursor: first.cursor, batch_id: first.batch_id })).toMatchObject({ done: true });

  // One thing a call is filed, and a project that is not text is refused even when the id finds what it names.
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  await call('codex@test', 'folder_add', { project: 'Launch', name: 'Research' });
  const page = await owner.mutation(api.docs.create, { workspaceId, projectId, title: 'Plan' });
  const venues = await owner.mutation(api.databases.create, { workspaceId, projectId, name: 'Venues' });
  await expect(call('codex@test', 'file', { doc: page, database: venues, folder: 'Research' })).rejects.toThrow(/File one thing a call; not doc and database/);
  expect(await t.run(async (ctx: any) => [(await ctx.db.get('docs', page)).folderId ?? null, (await ctx.db.get('databases', venues)).folderId ?? null])).toEqual([null, null]);
  const board = await owner.mutation(api.boards.create, { workspaceId, name: 'Map' });
  await expect(call('codex@test', 'doc_update', { id: page, project: false, title: 'Renamed' })).rejects.toThrow(/project must name one/);
  await expect(call('codex@test', 'board_update', { id: board, project: {}, name: 'Renamed' })).rejects.toThrow(/project must name one/);
  // A restore finds an archived board by its id alone, and still reads project first.
  await call('codex@test', 'board_update', { id: board, archived: true });
  await expect(call('codex@test', 'board_update', { id: board, archived: false, project: { unknown: true } })).rejects.toThrow(/project must name one/);
  expect(await t.run(async (ctx: any) => (await ctx.db.get('boards', board)).archived)).toBe(true);
  await call('codex@test', 'board_update', { id: board, archived: false });
  expect(await t.run(async (ctx: any) => [(await ctx.db.get('docs', page)).title, (await ctx.db.get('boards', board)).name])).toEqual(['Plan', 'Map']);
});

test('a view saved with a setting left null still saves, a filter page takes its limit, and a folder goes only before one beside it', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Bugs' });

  // Null is what an older view kept for a setting it never had; the app reads it as unset.
  const { id: view } = await call('codex@test', 'db_view_save', { database, name: 'Cards', type: 'gallery' });
  await t.run(async (ctx: any) => {
    const saved = await ctx.db.get('databaseViews', view);
    await ctx.db.patch('databaseViews', view, { config: { ...saved.config, settings: { cardSize: null, calendarMode: null, timelineTable: null, showEmptyGroups: null } } });
  });
  expect(await call('codex@test', 'db_view_save', { database, view: 'Cards', name: 'All cards' })).toMatchObject({ name: 'All cards' });
  // Anything else is checked: a timeline zoomed to false drew at NaN.
  await expect(call('codex@test', 'db_view_save', { database, name: 'Plan', type: 'timeline', settings: { timelineZoom: false } })).rejects.toThrow(/Invalid timeline zoom/);
  // A condition a filter does not have is refused, not left out to show more than was asked for.
  await expect(
    call('codex@test', 'db_view_save', {
      database,
      name: 'Open',
      filters: { op: 'and', filters: [{ property: 'Name', op: 'not_empty' }], exclude: { property: 'Name', op: 'equals', value: 'Secret' } },
    }),
  ).rejects.toThrow(/A filter group takes op, filters; not exclude/);
  await expect(call('codex@test', 'db_query', { database, filters: { property: 'Name', op: 'equals', value: 'x', negate: true } })).rejects.toThrow(
    /A filter takes property, propertyId, op, value; not negate/,
  );
  await expect(call('codex@test', 'db_query', { database, sorts: [{ property: 'Name', direction: 'asc', nulls: 'last' }] })).rejects.toThrow(/not nulls/);
  expect((await t.run(async (ctx: any) => ctx.db.query('databaseViews').collect())).map((v: any) => v.name)).not.toEqual(
    expect.arrayContaining(['Open']),
  );

  await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'One' }, { Name: 'Two' }, { Name: 'Three' }] });
  const page = await call('codex@test', 'db_rows_update', { database, filters: { property: 'Name', op: 'not_empty' }, values: { Name: 'Seen' }, limit: 2 });
  expect(page.cursor).toEqual(expect.any(String));
  const names = await t.run(async (ctx: any) => (await ctx.db.query('databaseRows').collect()).filter((r: any) => r.databaseId === database).map((r: any) => Object.values(r.values)[0]));
  expect(names.filter((n: unknown) => n === 'Seen')).toHaveLength(2);
  // Every update changes edited time, so pages sorted by it would visit a row again: more than a page is refused.
  await call('codex@test', 'db_property_add', { database, property: { name: 'Edited', type: 'edited_time' } });
  await expect(
    call('codex@test', 'db_rows_update', { database, filters: { property: 'Name', op: 'not_empty' }, sorts: [{ property: 'Edited', direction: 'asc' }], values: { Name: 'Again' }, limit: 1 }),
  ).rejects.toThrow(/changes the sort of more rows than one page holds/);

  // A row is not moved while a property is converted: the move sets what the conversion staged.
  await call('codex@test', 'db_property_add', { database, property: { name: 'Kind', type: 'text' } });
  await call('codex@test', 'db_rows_add', { database, rows: Array.from({ length: 101 }, (_, i) => ({ Name: `Bug ${i}` })) });
  const [parent, child] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Parent' }, { Name: 'Child' }] })).ids;
  const going = await call('codex@test', 'db_property_convert', { database, property: 'Kind', type: 'select' });
  expect(going.done).toBe(false);
  await expect(call('codex@test', 'db_row_move', { database, row: child, parent })).rejects.toThrow(/A property is being converted/);
  await call('codex@test', 'db_property_convert_cancel', { database });

  await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const add = (name: string, parent?: string) => call('codex@test', 'folder_add', { project: 'Launch', name, parent });
  await add('Research');
  await add('Notes', 'Research');
  const ideas = await add('Ideas');
  await expect(call('codex@test', 'folder_update', { project: 'Launch', folder: 'Ideas', before: 'Research / Notes' })).rejects.toThrow(
    /before names another folder in the parent it goes to/,
  );
  expect(await t.run(async (ctx: any) => (await ctx.db.get('folders', ideas.id)).parentId ?? null)).toBeNull();
});

test('a setting saved before it was checked blocks no other change, and a wrong one names its field', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Bugs' });
  const schema = async () => (await call('codex@test', 'db_schema', { database })).properties;
  await call('codex@test', 'db_property_add', { database, property: { name: 'Notes', type: 'text' } });
  await call('codex@test', 'db_property_add', { database, property: { name: 'Score', type: 'number' } });
  // Notes kept the text "false" from before flags were checked. Other properties still change, and so does its name.
  await t.run(async (ctx: any) => {
    const d = await ctx.db.get('databases', database);
    await ctx.db.patch('databases', database, { properties: d.properties.map((p: any) => (p.name === 'Notes' ? { ...p, settings: { relative: 'false' } } : p)) });
  });
  await call('codex@test', 'db_property_update', { database, property: 'Score', name: 'Points' });
  await call('codex@test', 'db_property_update', { database, property: 'Notes', name: 'Remarks' });
  expect(await call('codex@test', 'db_property_convert', { database, property: 'Points', type: 'text' })).toMatchObject({ done: true });
  await owner.mutation(api.databases.properties, { databaseId: database, properties: await schema() });
  await expect(call('codex@test', 'db_property_update', { database, property: 'Remarks', settings: { relative: 'no' } })).rejects.toThrow(
    /Remarks: relative is true or false/,
  );
  // A wrong setting names its field.
  const add = async (property: Record<string, unknown>) => owner.mutation(api.databases.properties, { databaseId: database, properties: [...(await schema()), property] });
  await expect(add({ id: 'p_link', name: 'Link', type: 'relation', settings: { relation: { databaseId: database, pairedPropertyId: 5 } } })).rejects.toThrow(
    /Link: relation.pairedPropertyId is a property ID, as text/,
  );
  await expect(add({ id: 'p_count', name: 'Count', type: 'rollup', settings: { rollup: { relationId: 'p_link', propertyId: 7, operation: 'count' } } })).rejects.toThrow(
    /Count: rollup.propertyId is a property ID, as text/,
  );
});

test('a filter or sort naming two properties, null on merged view settings and a search beside row IDs are refused', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Bugs' });
  const schema = async () => (await call('codex@test', 'db_schema', { database })).properties;
  const [title] = await schema();
  // A filter or sort that names two properties is refused: one of them was ignored.
  await call('codex@test', 'db_property_add', { database, property: { name: 'Flag', type: 'checkbox' } });
  const flag = (await schema()).find((p: any) => p.name === 'Flag').id;
  await expect(call('codex@test', 'db_view_save', { database, name: 'Alpha', filters: { property: 'Name', propertyId: flag, op: 'equals', value: 'Alpha' } })).rejects.toThrow(
    `A filter names two properties: Name and ${flag}`,
  );
  await expect(call('codex@test', 'db_query', { database, sorts: [{ property: 'Name', propertyId: flag, direction: 'asc' }] })).rejects.toThrow(/A sort names two properties/);
  expect(await call('codex@test', 'db_query', { database, sorts: [{ property: 'Name', propertyId: title.id, direction: 'asc' }] })).toMatchObject({ rows: [] });
  // Settings and widths are merged one by one, so null on the whole is refused rather than doing nothing.
  await call('codex@test', 'db_view_save', { database, name: 'Cards', type: 'gallery', settings: { cardSize: 'large' } });
  await expect(call('codex@test', 'db_view_save', { database, view: 'Cards', settings: null })).rejects.toThrow(/settings takes the ones to change/);
  await expect(call('codex@test', 'db_view_save', { database, view: 'Cards', widths: null })).rejects.toThrow(/widths takes the ones to change/);

  // Rows named by ID are those rows: a search beside them is refused, not ignored.
  const [secret, open] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Secret' }, { Name: 'Public' }] })).ids;
  await expect(call('codex@test', 'db_rows_update', { database, row_ids: [open], search: 'Secret', values: { Name: 'Changed' } })).rejects.toThrow(
    /search goes with filters/,
  );
  // A two-way relation within the database changes its pair, so pages sorted by the pair would visit a row again.
  await call('codex@test', 'db_property_add', { database, property: { name: 'Blocks', type: 'relation', settings: { relation: { databaseId: database } } } });
  await expect(
    call('codex@test', 'db_rows_update', { database, filters: { property: 'Name', op: 'not_empty' }, sorts: [{ property: 'Bugs (Blocks)', direction: 'asc' }], values: { Blocks: [secret] }, limit: 1 }),
  ).rejects.toThrow(/changes the sort of more rows than one page holds/);
});

test('undo waits for a conversion, which would write back what it staged', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Bugs' });
  const [open] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Public' }] })).ids;
  await call('codex@test', 'db_property_add', { database, property: { name: 'Kind', type: 'text' } });
  await call('codex@test', 'db_rows_add', { database, rows: Array.from({ length: 101 }, (_, i) => ({ Name: `Bug ${i}`, Kind: '1' })) });
  await call('codex@test', 'db_rows_update', { database, row_ids: [open], values: { Kind: '2' }, batch_id: 'kind-2' });
  expect((await call('codex@test', 'db_property_convert', { database, property: 'Kind', type: 'number' })).done).toBe(false);
  await expect(owner.mutation(api.databases.undo, { databaseId: database, batchId: 'kind-2', undoId: 'u1' })).rejects.toThrow(/A property is being converted/);
  await call('codex@test', 'db_property_convert_cancel', { database });
});

test('a project named beside an id must be the item’s own', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  // Both projects have a Shared folder.
  const [vale, ops] = [await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' }), await owner.mutation(api.projects.create, { workspaceId, name: 'Ops' })];
  for (const project of ['Vale', 'Ops']) await call('codex@test', 'folder_add', { project, name: 'Shared' });
  const venues = await owner.mutation(api.databases.create, { workspaceId, projectId: vale, name: 'Venues' });
  await expect(call('codex@test', 'file', { database: venues, project: 'Ops', folder: 'Shared' })).rejects.toThrow(/That database is in Vale, not Ops/);
  expect(await t.run(async (ctx: any) => (await ctx.db.get('databases', venues)).folderId ?? null)).toBeNull();
  const board = await owner.mutation(api.boards.create, { workspaceId, projectId: vale, name: 'Map' });
  await expect(call('codex@test', 'board_update', { id: board, project: 'Ops', name: 'Moved' })).rejects.toThrow(/That board is not in Ops/);
  const page = await owner.mutation(api.docs.create, { workspaceId, projectId: ops, title: 'Plan' });
  await expect(call('codex@test', 'doc_update', { id: page, project: 'Vale', title: 'Moved' })).rejects.toThrow(/That doc is not in Vale/);
  await call('codex@test', 'board_update', { id: board, archived: true });
  await expect(call('codex@test', 'board_update', { id: board, archived: false, project: 'Nowhere' })).rejects.toThrow(/No project/);
  expect(await t.run(async (ctx: any) => (await ctx.db.get('boards', board)).archived)).toBe(true);
  expect(await call('codex@test', 'board_update', { id: board, archived: false, project: 'Vale' })).toMatchObject({ archived: false, name: 'Map' });
});

test('a channel it cannot see is missing whatever project is named, and a property name that is another’s ID names neither', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  // Another workspace's channel reads as one that does not exist, never as one in a project named.
  const theirs = await workspace(t, 'Stranger', 'Elsewhere');
  const secret = await theirs.owner.mutation(api.projects.create, { workspaceId: theirs.workspaceId, name: 'Secret acquisition' });
  const channel = await theirs.owner.mutation(api.channels.create, { workspaceId: theirs.workspaceId, projectId: secret, name: 'deal' });
  const refusal = await call('codex@test', 'file', { channel, project: 'Launch', folder: '' }).catch((e: Error) => e.message);
  expect(refusal).toMatch(/No channel/);
  expect(refusal).not.toMatch(/Secret/);

  // A name that is another property's ID names neither, whatever it is used for: one was written or removed in the
  // other's place.
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Deals' });
  await call('codex@test', 'db_property_add', { database, property: { id: 'alpha', name: 'State', type: 'text' } });
  await call('codex@test', 'db_property_add', { database, property: { id: 'State', name: 'Confidential', type: 'text' } });
  const both = /State is the ID of Confidential and the name of another property/;
  await expect(call('codex@test', 'db_query', { database, filters: { property: 'State', op: 'empty' } })).rejects.toThrow(both);
  await expect(call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Example', State: 'Open' }] })).rejects.toThrow(both);
  await expect(call('codex@test', 'db_property_remove', { database, property: 'State' })).rejects.toThrow(both);
  // Each is still reached another way.
  const [row] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Example', alpha: 'Open', Confidential: 'Hidden' }] })).ids;
  expect(await t.run(async (ctx: any) => (await ctx.db.get('databaseRows', row)).values)).toMatchObject({ alpha: 'Open', State: 'Hidden' });
  await expect(call('codex@test', 'db_query', { database, filters: { property: 'Confidential', propertyId: 'alpha', op: 'empty' } })).rejects.toThrow(
    /A filter names two properties: Confidential and alpha/,
  );
  await call('codex@test', 'db_property_remove', { database, property: 'alpha' });
  expect((await call('codex@test', 'db_schema', { database })).properties.map((p: any) => p.id)).not.toContain('alpha');
  // propertyId is an ID only.
  await expect(call('codex@test', 'db_query', { database, filters: { propertyId: 'Confidential', op: 'empty' } })).rejects.toThrow(/No property with the ID Confidential/);
});

test('a successor by ID may be in another project, null names no project, and widths and a relation take no null', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const [vale, ops] = [await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' }), await owner.mutation(api.projects.create, { workspaceId, name: 'Ops' })];
  const old = await owner.mutation(api.docs.create, { workspaceId, projectId: vale, title: 'Old plan' });
  const next = await owner.mutation(api.docs.create, { workspaceId, projectId: ops, title: 'New plan' });
  expect(await call('codex@test', 'doc_metadata', { id: old, project: 'Vale', supersededBy: next })).toMatchObject({ ok: true });
  // Null is refused rather than read as no project, which let an item in any project through.
  await expect(call('codex@test', 'doc_update', { id: old, project: null, title: 'Renamed' })).rejects.toThrow(/project must name one/);
  await expect(call('codex@test', 'file', { doc: old, project: null, folder: '' })).rejects.toThrow(/project must name one/);
  const board = await owner.mutation(api.boards.create, { workspaceId, projectId: vale, name: 'Map' });
  await expect(call('codex@test', 'board_update', { id: board, project: null, name: 'Renamed' })).rejects.toThrow(/project must name one/);
  await expect(call('codex@test', 'board_read', { id: board, project: null })).rejects.toThrow(/project must name one/);
  await call('codex@test', 'board_update', { id: board, archived: true });
  await expect(call('codex@test', 'board_update', { id: board, project: null, archived: false })).rejects.toThrow(/project must name one/);
  expect(await t.run(async (ctx: any) => (await ctx.db.get('boards', board)).archived)).toBe(true);

  // The tool says widths is an object, as db_view_save takes it; null on one width still resets it.
  const widths = (createTools() as any[]).find((tool) => tool.name === 'db_view_save').inputSchema.properties.widths;
  expect(widths).toMatchObject({ type: 'object', additionalProperties: { type: ['number', 'null'] } });
  // A relation left two-way by default reads null as true, so null is refused.
  const database = await owner.mutation(api.databases.create, { workspaceId, name: 'Bugs' });
  await expect(
    call('codex@test', 'db_property_add', { database, property: { name: 'Blocks', type: 'relation', settings: { relation: { databaseId: database, twoWay: null } } } }),
  ).rejects.toThrow(/Blocks: relation.twoWay is true or false/);
  // group_by and totals go with filters, as the rest of a query does.
  const [row] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'One' }] })).ids;
  await expect(call('codex@test', 'db_rows_update', { database, row_ids: [row], values: { Name: 'Two' }, group_by: 'Nope' })).rejects.toThrow(/group_by goes with filters/);
});

test('a template or option named by another’s ID is refused, and a supplied selector is never dropped unsaid', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const vale = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  // Template A renamed to B's ID: deleting by that ID once deleted A. A new name like that is refused now; one saved
  // before the rule is refused when named, and reached by template_id.
  const database = await owner.mutation(api.databases.create, { workspaceId, projectId: vale, name: 'Bugs' });
  const { id: a } = await call('codex@test', 'db_template_save', { database, name: 'A', values: {} });
  const { id: b } = await call('codex@test', 'db_template_save', { database, name: 'B', values: {} });
  await expect(call('codex@test', 'db_template_save', { database, template: a, name: b })).rejects.toThrow(
    new RegExp(`${b} is the ID of the template B. Give this template another name`),
  );
  await t.run((ctx: any) => ctx.db.patch('databaseTemplates', a, { name: b }));
  await expect(call('codex@test', 'db_template_delete', { database, template: b })).rejects.toThrow(
    new RegExp(`${b} is the ID of B and the name of another template.*Or name it by template_id`),
  );
  await expect(call('codex@test', 'db_rows_add', { database, template: b, rows: [{ Name: 'From a template' }] })).rejects.toThrow(
    new RegExp(`${b} is the ID of B and the name of another template`),
  );
  expect((await call('codex@test', 'db_templates', { database })).map((x: any) => x.id).sort()).toEqual([a, b].sort());
  await call('codex@test', 'db_template_save', { database, template_id: a, name: 'A again' });
  await expect(call('codex@test', 'db_template_delete', { database, template: 'B', template_id: b })).rejects.toThrow(/template or template_id, not both/);
  await call('codex@test', 'db_template_delete', { database, template: 'B' });
  expect((await call('codex@test', 'db_templates', { database })).map((x: any) => x.id)).toEqual([a]);
  // An option whose name is another option's ID: refused when made, and when one from before is named. The other
  // option's own name still works, in a row and in a filter, and is stored by its ID.
  const crossed = { name: 'Stage', type: 'select', settings: { options: [{ id: 'o_done', name: 'o_open', color: 'gray' }, { id: 'o_open', name: 'Open', color: 'blue' }] } };
  await expect(call('codex@test', 'db_property_add', { database, property: crossed })).rejects.toThrow(/o_open is the ID of the option Open in Stage/);
  await call('codex@test', 'db_property_add', { database, property: { ...crossed, settings: { options: [{ id: 'o_done', name: 'Done', color: 'gray' }, crossed.settings.options[1]] } } });
  await t.run(async (ctx: any) => {
    const d = await ctx.db.get('databases', database);
    const properties = d.properties.map((p: any) => (p.name === 'Stage' ? { ...p, settings: crossed.settings } : p));
    await ctx.db.patch('databases', database, { properties });
  });
  await expect(call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'One', Stage: 'o_open' }] })).rejects.toThrow(
    /o_open is the ID of Open and the name of another option of Stage/,
  );
  await expect(call('codex@test', 'db_query', { database, filters: { property: 'Stage', op: 'equals', value: 'o_open' } })).rejects.toThrow(
    /o_open is the ID of Open and the name of another option of Stage/,
  );
  const [open] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Two', Stage: 'Open' }] })).ids;
  const stage = ((await t.run((ctx: any) => ctx.db.get('databases', database))) as any).properties.find((p: any) => p.name === 'Stage').id;
  expect(((await t.run((ctx: any) => ctx.db.get('databaseRows', open))) as any).values[stage]).toBe('o_open');
  expect((await call('codex@test', 'db_query', { database, filters: { property: 'Stage', op: 'equals', value: 'Open' } })).rows.map((r: any) => r.id)).toEqual([open]);
  // A null selector is refused, not read as the other.
  await expect(call('codex@test', 'db_query', { database, filters: { property: 'Name', propertyId: null, op: 'empty' } })).rejects.toThrow(
    /leave one out rather than null/,
  );
  await expect(call('codex@test', 'db_query', { database, sorts: [{ property: null, propertyId: 'title' }] })).rejects.toThrow(/leave one out rather than null/);

  // Empty text beside an item names no project, so it is refused like null.
  const board = await owner.mutation(api.boards.create, { workspaceId, projectId: vale, name: 'Map' });
  await expect(call('codex@test', 'board_update', { id: board, project: '', name: 'Changed' })).rejects.toThrow(/project must name one/);
  const page = await owner.mutation(api.docs.create, { workspaceId, projectId: vale, title: 'Plan' });
  await expect(call('codex@test', 'doc_update', { id: page, project: '', title: 'Changed' })).rejects.toThrow(/project must name one/);
  // A before of null is refused, and nothing changes.
  await call('codex@test', 'folder_add', { project: 'Vale', name: 'First' });
  await call('codex@test', 'folder_add', { project: 'Vale', name: 'Second' });
  await expect(call('codex@test', 'folder_update', { project: 'Vale', folder: 'Second', name: 'Renamed', before: null })).rejects.toThrow(/before must name one/);
  expect((await call('codex@test', 'folders', { project: 'Vale' })).map((f: any) => f.path ?? f.name)).toContain('Second');
  // file needs a folder: "" takes an item out, and leaving it out moves nothing.
  await call('codex@test', 'file', { doc: page, folder: 'First' });
  await expect(call('codex@test', 'file', { doc: page })).rejects.toThrow(/Give folder/);
  await expect(call('codex@test', 'file', { doc: page, folder: null })).rejects.toThrow(/Give folder/);
  expect(await t.run(async (ctx: any) => (await ctx.db.get('docs', page)).folderId)).toBeDefined();
  // A choice it does not know names those it does.
  await expect(call('codex@test', 'project_update', { project: 'Vale', status: 'closed' })).rejects.toThrow(/Invalid status: use active, paused, done, archived/);
  await expect(call('codex@test', 'doc_update', { id: page, font: 'mono' })).rejects.toThrow(/Invalid font: use default, sans, serif/);
});

test('names taken by another’s ID are reached by ID alone, and no value, field or selector is dropped unsaid', async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const vale = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  const database = await owner.mutation(api.databases.create, { workspaceId, projectId: vale, name: 'Bugs' });
  const props = async () => ((await t.run((ctx: any) => ctx.db.get('databases', database))) as any).properties;
  const row = async (id: string) => ((await t.run((ctx: any) => ctx.db.get('databaseRows', id))) as any).values;

  // A property named as another's ID is refused when made; its own name in another case is not.
  await expect(call('codex@test', 'db_property_add', { database, property: { name: 'title', type: 'text' } })).rejects.toThrow(
    /title is the ID of the property Name/,
  );
  await call('codex@test', 'db_property_add', { database, property: { name: 'Title', type: 'text' } });
  // Two properties crossed before the rule: each name is the other's ID. property_id reaches one to rename it.
  await t.run(async (ctx: any) => {
    const d = await ctx.db.get('databases', database);
    const properties = [...d.properties, { id: 'alpha', name: 'beta', type: 'text' }, { id: 'beta', name: 'alpha', type: 'text' }];
    await ctx.db.patch('databases', database, { properties });
  });
  await expect(call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'One', beta: 'x' }] })).rejects.toThrow(
    /beta is the ID of alpha and the name of another property.*rename one with db_property_update and property_id/,
  );
  await expect(call('codex@test', 'db_property_update', { database, property: 'alpha', property_id: 'alpha', name: 'Gamma' })).rejects.toThrow(
    /property or property_id, not both/,
  );
  await call('codex@test', 'db_property_update', { database, property_id: 'alpha', name: 'Gamma' });
  const [one] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'One', Gamma: 'g', beta: 'a' }] })).ids;
  expect(await row(one)).toMatchObject({ alpha: 'g', beta: 'a' });
  await call('codex@test', 'db_property_remove', { database, property_id: 'beta' });
  expect((await props()).map((p: any) => p.id)).not.toContain('beta');

  // Two keys for one property, its name and its ID: one value would replace the other.
  const title = (await props()).find((p: any) => p.name === 'Title').id;
  await expect(call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Requested', Title: 'Asked', [title]: 'Overwrites' }] })).rejects.toThrow(
    new RegExp(`${title} names Title, which has a value already in this row; give it once`),
  );
  await expect(call('codex@test', 'db_rows_update', { database, row_ids: [one], values: { Title: 'h', [title]: 'i' } })).rejects.toThrow(
    /names Title, which has a value already/,
  );
  await expect(call('codex@test', 'db_template_save', { database, name: 'T', values: { Title: 'x', [title]: 'y' } })).rejects.toThrow(/give it once/);
  expect(await row(one)).toMatchObject({ alpha: 'g' });

  // Two options with one name: an update naming it would keep one and clear the rows holding the other.
  await call('codex@test', 'db_property_add', {
    database,
    property: { name: 'Colour', type: 'select', settings: { options: [{ id: 'o_first', name: 'Red', color: 'red' }, { id: 'o_second', name: 'Red', color: 'pink' }] } },
  });
  const colour = (await props()).find((p: any) => p.name === 'Colour').id;
  const [pink] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Pink', Colour: 'o_second' }] })).ids;
  await expect(call('codex@test', 'db_property_update', { database, property: 'Colour', settings: { options: ['Red'] } })).rejects.toThrow(
    /2 options of Colour are called Red\. Give each as \{id, name\}/,
  );
  expect((await row(pink))[colour]).toBe('o_second');
  await call('codex@test', 'db_property_update', { database, property: 'Colour', settings: { options: [{ id: 'o_second', name: 'Pink' }] } });
  expect((await row(pink))[colour]).toBe('o_second');

  // Commas: a name with one is read whole, from text as from a list; two options with that name are refused either way.
  await call('codex@test', 'db_property_add', {
    database,
    property: { name: 'Tags', type: 'multi_select', settings: { options: [{ id: 'o_rg', name: 'Red, green', color: 'red' }, { id: 'o_red', name: 'Red', color: 'red' }, { id: 'o_blue', name: 'Blue', color: 'blue' }] } },
  });
  const tags = (await props()).find((p: any) => p.name === 'Tags').id;
  const [mixed] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Mixed', Tags: 'Red, green, Blue' }] })).ids;
  expect((await row(mixed))[tags]).toEqual(['o_rg', 'o_blue']);
  const [red] = (await call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Red', Tags: 'red' }] })).ids;
  expect((await row(red))[tags]).toEqual(['o_red']);
  await call('codex@test', 'db_property_update', {
    database,
    property: 'Tags',
    settings: { options: [{ id: 'o_rg', name: 'Red, green' }, { id: 'o_red', name: 'Red, green' }, { id: 'o_blue', name: 'Blue' }] },
  });
  for (const Tags of ['Red, green', ['Red, green']])
    await expect(call('codex@test', 'db_rows_add', { database, rows: [{ Name: 'Two', Tags }] })).rejects.toThrow(/2 options of Tags are called Red, green\. Use its ID from db_schema/);

  // A misspelt field on one issue of a batch is refused, and none of the batch is filed.
  await expect(
    call('codex@test', 'issue_add', { project: 'Vale', issues: [{ title: 'Fine' }, { title: 'Completed task', statuz: 'done' }] }),
  ).rejects.toThrow(/issues\[1\] takes project, title, .*; not statuz/);
  expect((await call('codex@test', 'issues', { project: 'Vale' })).issues).toHaveLength(0);

  // A move selector of null or "" is refused, and the rest of the call changes nothing.
  const [{ key }] = await call('codex@test', 'issue_add', { project: 'Vale', title: 'Keep me' });
  for (const move of [{ before: null }, { after: '' }])
    await expect(call('codex@test', 'issue_update', { id: key, title: 'Changed', ...move })).rejects.toThrow(/(before|after) must name one/);
  expect((await call('codex@test', 'issue', { id: key })).title).toBe('Keep me');

  // file: a second selector given as null is refused, not skipped while the doc moves.
  const page = await owner.mutation(api.docs.create, { workspaceId, projectId: vale, title: 'Plan' });
  await call('codex@test', 'folder_add', { project: 'Vale', name: 'Shared' });
  await expect(call('codex@test', 'file', { doc: page, database: null, folder: 'Shared' })).rejects.toThrow(/File one thing a call; not doc and database/);
  await expect(call('codex@test', 'file', { doc: '', folder: 'Shared' })).rejects.toThrow(/doc must name one/);
  expect(await t.run(async (ctx: any) => (await ctx.db.get('docs', page)).folderId)).toBeNull();
});

// kob-475: a page's details name its successor only to an agent that may see it, and carry none of the page's text.
test("doc_details names a page's successor only when the agent may see it, and never its search text", async () => {
  const t = setup();
  const { owner, workspaceId, call } = await workspace(t, 'Rohit', 'KRNL');
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Restricted' });
  const old = await owner.mutation(api.docs.create, { workspaceId, projectId, title: 'Old plan' });
  const next = await owner.mutation(api.docs.create, { workspaceId, projectId, folderId, title: 'New plan' });
  await owner.mutation(api.knowledge.updateMetadata, { docId: old, supersededBy: next });
  await t.run(async (ctx: any) => ctx.db.patch('docs', old, { searchTail: 'the end of the old plan' }));
  await call('codex@test', 'checkin');
  const seen = await call('codex@test', 'doc_details', { id: old });
  expect(seen.successor).toMatchObject({ _id: next });
  expect(seen.doc.supersededBy).toBe(next);
  expect(seen.doc).not.toHaveProperty('searchTail');
  await owner.mutation(api.folders.setAccess, { folderId, members: [] });
  const hidden = await call('codex@test', 'doc_details', { id: old });
  expect(hidden.successor).toBeNull();
  expect(hidden.doc).not.toHaveProperty('supersededBy');
  expect(hidden.doc).not.toHaveProperty('searchTail');

  const child = await owner.mutation(api.docs.create, { workspaceId, projectId, parentId: old, title: 'Child' });
  const childDetails = await call('codex@test', 'doc_details', { id: child });
  const page = await call('codex@test', 'docs_page', { project: 'Vale' });
  for (const row of [childDetails.parent, page.page.find((d: { _id: string }) => d._id === old), page.documents.find((d: { id: string }) => d.id === old)]) {
    expect(row).toMatchObject({ _id: old });
    expect.soft(row).not.toHaveProperty('searchTail');
    expect.soft(row).not.toHaveProperty('supersededBy');
  }
});
