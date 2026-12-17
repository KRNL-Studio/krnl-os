/*
 * Folders inside a project: Marketing, Admin, and inside them Campaigns, Q4… A folder can
 * hold the project's channels, issues, docs and boards; everything stays in the project.
 *
 * Who may do what:
 * - anyone who can edit something in the project adds, renames, nests, reorders and deletes
 *   folders, and files what they can edit into the folders they can see;
 * - only owners and admins restrict a folder, or make any move that changes who can see
 *   something (a folder, an item, or a deleted folder's contents, and everything below them),
 *   wider or narrower. Choosing who sees what is the same kind of decision as room codes and
 *   roles, which are theirs too; letting anyone with edit access do it would let one member
 *   quietly hide work from, or open it up to, the rest.
 *
 * The access rule itself is in lib/access.ts (`access`).
 */
import { v } from 'convex/values';
import { internalMutation, mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import schema from './schema';
import {
  access, activeDeletion,
  audienceChanges,
  audienceOf,
  currentMembers,
  FOLDER_LIMIT,
  fail,
  foldersOf,
  isAdmin,
  memberOf,
  requireMember,
  sameAudience,
  widens,
  type Access,
  type Feature,
  type Perms,
} from './lib/access';
import { rebaseRetainedFiles } from './filesAccess';
import { assertFoldersSettled } from './lib/moves';
import { deciderFor } from './deleteForever';
import { shownStatus } from '../shared/knowledgeStatus';
import { deviceFor } from './lib/runPolicy';
import { takeVisible } from './lib/scan';
import { queueHolds } from './lib/workQueueState';
import { touchIssue } from './lib/issueActivity';
import { eachOnce, manyV } from './lib/many';

export const itemKind = v.union(v.literal('channel'), v.literal('issue'), v.literal('doc'), v.literal('board'), v.literal('database'));
export type ItemKind = 'channel' | 'issue' | 'doc' | 'board' | 'database';
/** A database is governed like its pages: by the docs feature. */
export const FEATURE_OF: Record<ItemKind, Feature> = { channel: 'chat', issue: 'issues', doc: 'docs', board: 'boards', database: 'docs' };
/** Most things filed in one folder that a single folder read or delete will handle. */
const FOLDER_CONTENTS = 500;

export const MAX_DEPTH = 20;
const ASK_AN_ADMIN = 'That would change who can see it, which only an owner or admin can do. Ask an admin.';

/** Anyone who can edit something in a project can organise its folders. */
export const canOrganise = (p: Perms) => p.chat === 'edit' || p.issues === 'edit' || p.docs === 'edit' || p.boards === 'edit';
const seesProject = (p: Perms) => p.chat !== 'none' || p.issues !== 'none' || p.docs !== 'none' || p.boards !== 'none';

const cleanName = (name: string) => {
  const n = name.trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!n) fail('bad_request', 'Give the folder a name');
  return n;
};

/** A folder this member can see, in this project when one is given. */
export async function visibleFolder(ac: Access, folderId: Id<'folders'>, projectId?: Id<'projects'>) {
  const f = (await ac.folders()).get(folderId);
  if (!f || (projectId && f.projectId !== projectId) || !(await ac.open(f._id)) || !seesProject(await ac.perms(f.projectId))) {
    fail('not_found', 'No such folder');
  }
  return f;
}

function depthOf(all: Map<Id<'folders'>, Doc<'folders'>>, folderId: Id<'folders'> | undefined) {
  let n = 0;
  for (let f = folderId ? all.get(folderId) : undefined; f && n <= MAX_DEPTH; f = f.parentId ? all.get(f.parentId) : undefined) n++;
  return n;
}

function siblings(all: Map<Id<'folders'>, Doc<'folders'>>, projectId: Id<'projects'>, parentId: Id<'folders'> | undefined) {
  return [...all.values()].filter((f) => f.projectId === projectId && f.parentId === parentId).sort((a, b) => a.order - b.order);
}

export async function createFolder(ctx: MutationCtx, me: Doc<'members'>, a: { projectId: Id<'projects'>; parentId?: Id<'folders'>; name: string }) {
  const project = await ctx.db.get('projects', a.projectId);
  if (!project || project.workspaceId !== me.workspaceId) fail('not_found', 'No such project');
  const ac = access(ctx, me);
  if (!canOrganise(await ac.perms(project._id))) fail('forbidden', 'You need edit access in this project to add folders');
  await assertFoldersSettled(ctx, project._id);
  if (a.parentId) await visibleFolder(ac, a.parentId, project._id);
  const all = await ac.folders();
  // Every folder in the workspace is read for access checks, so a new one past the read cap would be invisible.
  if (all.size >= FOLDER_LIMIT || all.truncated) fail('bad_request', 'This workspace has too many folders to add another');
  if (depthOf(all, a.parentId) >= MAX_DEPTH) fail('bad_request', 'Folders go twenty deep at most');
  const last = siblings(all, project._id, a.parentId).slice(-1)[0];
  return await ctx.db.insert('folders', {
    workspaceId: me.workspaceId,
    projectId: project._id,
    parentId: a.parentId,
    name: cleanName(a.name),
    order: (last?.order ?? 0) + 1,
  });
}

export const create = mutation({
  args: { projectId: v.id('projects'), parentId: v.optional(v.id('folders')), name: v.string() },
  returns: v.id('folders'),
  handler: async (ctx, a) => {
    const project = await ctx.db.get('projects', a.projectId);
    if (!project) fail('not_found', 'No such project');
    return await createFolder(ctx, await requireMember(ctx, project.workspaceId), a);
  },
});

/** The signed-in member, for a folder's workspace. */
async function signedIn(ctx: MutationCtx, folderId: Id<'folders'>) {
  const row = await ctx.db.get('folders', folderId);
  if (!row) fail('not_found', 'No such folder');
  return await requireMember(ctx, row.workspaceId);
}

/** A folder `me` may organise. */
async function organisable(ctx: MutationCtx, me: Doc<'members'>, folderId: Id<'folders'>) {
  const ac = access(ctx, me);
  const f = await visibleFolder(ac, folderId);
  if (!canOrganise(await ac.perms(f.projectId))) fail('forbidden', 'You need edit access in this project to change folders');
  await assertFoldersSettled(ctx, f.projectId);
  return { f, me, ac, all: await ac.folders() };
}

export const rename = mutation({
  args: { folderId: v.id('folders'), name: v.string() },
  returns: v.null(),
  handler: async (ctx, { folderId, name }) => {
    await renameFolder(ctx, await signedIn(ctx, folderId), folderId, name);
    return null;
  },
});

/** Rename a folder, as the app and the agent API both do it. */
export async function renameFolder(ctx: MutationCtx, me: Doc<'members'>, folderId: Id<'folders'>, name: string) {
  await organisable(ctx, me, folderId);
  await ctx.db.patch('folders', folderId, { name: cleanName(name) });
}

/** Nest a folder in another (or, with parentId null, at the top of the project), placed just before `before`. */
export const move = mutation({
  args: { folderId: v.id('folders'), parentId: v.union(v.id('folders'), v.null()), before: v.optional(v.id('folders')) },
  returns: v.null(),
  handler: async (ctx, { folderId, parentId, before }) => {
    await moveFolder(ctx, await signedIn(ctx, folderId), folderId, parentId, before);
    return null;
  },
});

/** Move a folder, as the app and the agent API both do it. Only an owner or admin may change who can see what
 *  is in it by moving it. */
export async function moveFolder(
  ctx: MutationCtx,
  me: Doc<'members'>,
  folderId: Id<'folders'>,
  parentId: Id<'folders'> | null,
  before?: Id<'folders'>,
) {
  const { f, ac, all } = await organisable(ctx, me, folderId);
  const to = parentId ?? undefined;
  if (to) {
    await visibleFolder(ac, to, f.projectId);
    for (let x = all.get(to), i = 0; x && i <= MAX_DEPTH; x = x.parentId ? all.get(x.parentId) : undefined, i++) {
      if (x._id === f._id) fail('bad_request', 'A folder cannot go inside itself');
    }
    const height = (id: Id<'folders'>): number => 1 + Math.max(0, ...[...all.values()].filter((c) => c.parentId === id).map((c) => height(c._id)));
    if (depthOf(all, to) + height(f._id) > MAX_DEPTH) fail('bad_request', 'Folders go twenty deep at most');
  }
  if (to !== f.parentId && !isAdmin(me) && audienceChanges(all, new Map(all).set(f._id, { ...f, parentId: to }))) {
    fail('forbidden', ASK_AN_ADMIN);
  }
  const list = siblings(all, f.projectId, to).filter((x) => x._id !== f._id);
  const at = before ? list.findIndex((x) => x._id === before) : -1;
  // Another folder than one beside where it goes used to put it last, unsaid.
  if (before && at < 0) fail('bad_request', 'before names another folder in the parent it goes to');
  list.splice(at < 0 ? list.length : at, 0, { ...f, parentId: to });
  for (const [i, x] of list.entries()) {
    if (x._id === f._id) await ctx.db.patch('folders', f._id, { parentId: to, order: i + 1 });
    else if (x.order !== i + 1) await ctx.db.patch('folders', x._id, { order: i + 1 });
  }
}

/** Restrict a folder to some members (owners and admins always see it), or with null open it to the project again. */
export const setAccess = mutation({
  args: { folderId: v.id('folders'), members: v.union(v.array(v.id('members')), v.null()) },
  returns: v.null(),
  handler: async (ctx, { folderId, members }) => {
    await setFolderAccess(ctx, await signedIn(ctx, folderId), folderId, members);
    return null;
  },
});

/** Restrict a folder to some members, or open it to everyone with access to its project (null): the browser, and
 *  agents over the API. An agent decides as its device's owner, never in a run (deciderFor). */
export async function setFolderAccess(ctx: MutationCtx, me: Doc<'members'>, folderId: Id<'folders'>, members: Id<'members'>[] | null) {
  const { f, all } = await organisable(ctx, me, folderId);
  if (!isAdmin(await deciderFor(ctx, me, 'decide'))) fail('forbidden', 'Only an owner or admin can choose who sees a folder');
  if (members === null) {
    await ctx.db.patch('folders', folderId, { restrictedTo: undefined });
    return;
  }
  const above = audienceOf(all, f.parentId);
  const before = new Set(f.restrictedTo ?? []);
  const out: Id<'members'>[] = [];
  for (const id of new Set(members)) {
    const m = await ctx.db.get('members', id);
    if (!m || m.workspaceId !== f.workspaceId || m.removed) fail('bad_request', 'That person is not in this workspace');
    // An archived agent keeps the access it had until a save leaves it out (the dialog lists it, marked archived),
    // and is never let in afresh.
    if (m.archivedAt && !before.has(id)) fail('bad_request', `${m.name} is archived. Restore it on the Agents page first.`);
    if (above !== 'all' && !above.has(id) && !isAdmin(m)) fail('bad_request', `${m.name} cannot see the folder this one is in`);
    // An agent sees only what its device owner can too (the owner holds its key), so the owner comes first.
    if (m.kind === 'agent') {
      const owner = (await deviceFor(ctx, m))?.owner;
      if (!owner) fail('bad_request', `${m.name} has no connected device with an owner here, so it cannot be let in`);
      if (!isAdmin(owner) && !members.includes(owner._id)) fail('bad_request', `Add ${owner.name} first, or pick an agent on a device they own`);
    }
    out.push(id);
  }
  await ctx.db.patch('folders', folderId, { restrictedTo: out.slice(0, 500) });
}

/** Delete a folder. Nothing in it is lost: its folders and everything filed in it move up to its parent. */
export const remove = mutation({
  args: { folderId: v.id('folders') },
  returns: v.object({ moved: v.number() }),
  handler: async (ctx, { folderId }) => removeFolder(ctx, await signedIn(ctx, folderId), folderId),
});

/** Delete a folder, as the app and the agent API both do it. Returns how many things moved up to its parent. */
export async function removeFolder(ctx: MutationCtx, me: Doc<'members'>, folderId: Id<'folders'>) {
  const { f, all } = await organisable(ctx, me, folderId);
  if (!isAdmin(me)) {
    // Its contents take its parent's audience, and its folders hang from its parent.
    const after = new Map(all);
    after.delete(f._id);
    for (const c of siblings(all, f.projectId, f._id)) after.set(c._id, { ...c, parentId: f.parentId });
    if (!sameAudience(audienceOf(all, f._id), audienceOf(all, f.parentId)) || audienceChanges(all, after)) fail('forbidden', ASK_AN_ADMIN);
  }
  return await removeBatch(ctx, f, all);
}

export const removeRest = internalMutation({
  args: { folderId: v.id('folders') },
  returns: v.null(),
  handler: async (ctx, { folderId }): Promise<null> => {
    const f = await ctx.db.get('folders', folderId);
    if (f) await removeBatch(ctx, f, await foldersOf(ctx, f.workspaceId));
    return null;
  },
});

async function removeBatch(ctx: MutationCtx, f: Doc<'folders'>, all: Map<Id<'folders'>, Doc<'folders'>>): Promise<{ moved: number }> {
  const up = f.parentId;
  await rebaseRetainedFiles(ctx, f, all);
  let moved = 0;
  let order = (siblings(all, f.projectId, up).slice(-1)[0]?.order ?? 0) + 1;
  for (const c of siblings(all, f.projectId, f._id)) {
    await ctx.db.patch('folders', c._id, { parentId: up, order: order++ });
    moved++;
  }
  // What is filed in this folder, read by its own folder id: the rest of the project is irrelevant.
  const issues = await ctx.db.query('issues').withIndex('by_folderId', (q) => q.eq('folderId', f._id)).take(FOLDER_CONTENTS + 1);
  const channels = await ctx.db.query('channels').withIndex('by_folderId', (q) => q.eq('folderId', f._id)).take(FOLDER_CONTENTS + 1);
  const docs = await ctx.db.query('docs').withIndex('by_folderId', (q) => q.eq('folderId', f._id)).take(FOLDER_CONTENTS + 1);
  const boards = await ctx.db.query('boards').withIndex('by_folderId', (q) => q.eq('folderId', f._id)).take(FOLDER_CONTENTS + 1);
  const databases = await ctx.db.query('databases').withIndex('by_folderId', (q) => q.eq('folderId', f._id)).take(FOLDER_CONTENTS + 1);
  let more = false;
  for (const rows of [issues, channels, docs, boards, databases]) {
    if (rows.length > FOLDER_CONTENTS) {
      rows.pop();
      more = true;
    }
  }
  let waiting = false;
  for (const [table, rows] of [
    ['issues', issues], ['channels', channels], ['docs', docs], ['boards', boards], ['databases', databases],
  ] as const) {
    for (const row of rows) {
      if (await activeDeletion(ctx, row._id)) {
        waiting = true;
        continue;
      }
      await ctx.db.patch(table, row._id, { folderId: up });
      if (table === 'issues') await touchIssue(ctx, row._id as Id<'issues'>);
      moved++;
    }
  }
  if (more || waiting) await ctx.scheduler.runAfter(waiting ? 60_000 : 0, internal.folders.removeRest, { folderId: f._id });
  else await ctx.db.delete('folders', f._id);
  return { moved };
}

/** Where something about an issue or channel may be said: a channel no wider than any of the
 *  folders given. The preferred channel, else one filed in one of those folders, else the
 *  project's general (or its first channel); undefined when none is narrow enough. */
export async function channelWithin(
  ctx: QueryCtx,
  workspaceId: Id<'workspaces'>,
  projectId: Id<'projects'> | undefined,
  folderIds: (Id<'folders'> | undefined)[],
  preferred?: Id<'channels'>,
) {
  const all = await foldersOf(ctx, workspaceId);
  const rows = await ctx.db
    .query('channels')
    .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', workspaceId).eq('projectId', projectId))
    .take(200);
  const fits = (c: Doc<'channels'> | undefined) => !!c && !c.archivedAt && folderIds.every((f) => !widens(all, f, c.folderId));
  const candidates = [
    rows.find((c) => c._id === preferred),
    // eslint-disable-next-line atlas/filter-after-limit -- every channel of one project is read: 200 only caps a small set, and nothing is listed (until 2027-04-30, needs Rohit's approval)
    ...rows.filter((c) => c.folderId && folderIds.includes(c.folderId)),
    rows.find((c) => c.name === 'general'),
    rows[0],
  ];
  return candidates.find(fits)?._id;
}

/** Where a run reports when it ends: where it was asked, if that is no wider than its issue. */
export async function reportChannel(ctx: QueryCtx, run: Doc<'runs'>) {
  // A channel alone cannot prove who may see every source of a hand-off. Its output stays on the run and in the asker's inbox.
  if (run.parentRunId) return undefined;
  const issue = run.issueId ? await ctx.db.get('issues', run.issueId) : null;
  const asked = run.channelId ? await ctx.db.get('channels', run.channelId) : null;
  const projectId = asked ? asked.projectId : (issue?.projectId ?? run.projectId);
  return await channelWithin(ctx, run.workspaceId, projectId, [issue?.folderId, asked?.folderId], asked?._id);
}

async function itemOf(ctx: QueryCtx, kind: ItemKind, id: string) {
  const table = ({ channel: 'channels', issue: 'issues', doc: 'docs', board: 'boards', database: 'databases' } as const)[kind];
  const nid = ctx.db.normalizeId(table, id);
  return nid ? await ctx.db.get(table, nid as never) : null;
}

/** File a channel, issue, doc or board in a folder of its project, or with none take it out. */
export async function fileItem(ctx: MutationCtx, me: Doc<'members'>, kind: ItemKind, id: string, folderId: Id<'folders'> | undefined) {
  const item = await itemOf(ctx, kind, id);
  if (!item || item.workspaceId !== me.workspaceId || await activeDeletion(ctx, item._id)) fail('not_found', `No such ${kind}`);
  // Access first, so that what is said about the item below goes only to someone who may change it. A page is where its
  // top page or database is filed.
  const ac = access(ctx, me);
  const feature = FEATURE_OF[kind];
  const place = kind === 'doc' ? await ac.listPlace(item as Doc<'docs'>) : { projectId: item.projectId, folderId: item.folderId };
  if (!(await ac.open(place.folderId))) fail('not_found', `No such ${kind}`);
  if (!(await ac.can(place, feature, 'edit'))) fail('forbidden', `You need edit access to ${feature} here`);
  if (!item.projectId) fail('bad_request', 'Only things in a project go in its folders');
  if (kind === 'doc' && ((item as Doc<'docs'>).databaseRowId || (item as Doc<'docs'>).databaseTemplateId)) fail('bad_request', 'A row page stays in its database');
  if (kind === 'doc' && (item as Doc<'docs'>).parentId) fail('bad_request', 'A page goes wherever its parent page is; move the top page');
  if (kind === 'database' && (item as Doc<'databases'>).archived) fail('not_found', 'No such database');
  if (kind === 'channel' && (item as Doc<'channels'>).name === 'general') fail('bad_request', 'Every project keeps its general channel at the top');
  if (folderId) {
    await visibleFolder(ac, folderId, item.projectId);
    if (!(await ac.can({ projectId: item.projectId, folderId }, feature, 'edit'))) fail('forbidden', `You need edit access to ${feature} here`);
  }
  if (folderId === item.folderId) return;
  // Queue dependencies and the reviewer's access are checked within one folder.
  if (kind === 'issue' && (await queueHolds(ctx, item as Doc<'issues'>)))
    fail('conflict', 'This issue is part of open Work queue jobs. Finish or cancel them before moving it');
  const all = await ac.folders();
  if (!isAdmin(me) && !sameAudience(audienceOf(all, item.folderId), audienceOf(all, folderId))) fail('forbidden', ASK_AN_ADMIN);
  if (kind === 'channel') await ctx.db.patch('channels', item._id as Id<'channels'>, { folderId });
  else if (kind === 'issue') {
    await ctx.db.patch('issues', item._id as Id<'issues'>, { folderId });
    await touchIssue(ctx, item._id as Id<'issues'>);
  }
  else if (kind === 'doc') await ctx.db.patch('docs', item._id as Id<'docs'>, { folderId });
  else if (kind === 'database') await ctx.db.patch('databases', item._id as Id<'databases'>, { folderId });
  else await ctx.db.patch('boards', item._id as Id<'boards'>, { folderId });
}

export const file = mutation({
  args: { kind: itemKind, id: v.string(), folderId: v.union(v.id('folders'), v.null()) },
  returns: v.null(),
  handler: async (ctx, { kind, id, folderId }) => {
    const item = await itemOf(ctx, kind, id);
    if (!item) fail('not_found', `No such ${kind}`);
    await fileItem(ctx, await requireMember(ctx, item.workspaceId), kind, id, folderId ?? undefined);
    return null;
  },
});

/** File several things in one folder at once, or take them all out (KOB-146). Each is filed as one is, and one that
 *  cannot be is skipped, saying why. */
export async function fileManyFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  items: { kind: ItemKind; id: string }[],
  folderId: Id<'folders'> | undefined,
) {
  const kindOf = new Map(items.map((i) => [i.id, i.kind]));
  return await eachOnce([...kindOf.keys()], 'things', async (id) => {
    await fileItem(ctx, me, kindOf.get(id)!, id, folderId);
  });
}

export const fileMany = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    items: v.array(v.object({ kind: itemKind, id: v.string() })),
    folderId: v.union(v.id('folders'), v.null()),
  },
  returns: manyV,
  handler: async (ctx, { workspaceId, items, folderId }) =>
    await fileManyFor(ctx, await requireMember(ctx, workspaceId), items, folderId ?? undefined),
});

const filed = v.object({
  kind: itemKind,
  id: v.string(),
  folderId: v.id('folders'),
  title: v.string(),
  key: v.optional(v.string()), // an issue's VAL-12
  status: v.optional(v.string()),
  icon: v.optional(v.string()),
  // A page's type and update time, and a database's row count, so a folder can list them in full.
  docType: v.optional(v.string()),
  updatedAt: v.optional(v.number()),
  rowCount: v.optional(v.number()),
});

/** What is filed in a project's folders, that this member can see. Unfiled things are on the project's own pages. */
export const contents = query({
  args: { projectId: v.id('projects') },
  returns: v.union(v.null(), v.array(filed)),
  handler: async (ctx, { projectId }) => {
    const project = await ctx.db.get('projects', projectId);
    if (!project) return null;
    const me = await memberOf(ctx, project.workspaceId);
    if (!me) return null;
    const ac = access(ctx, me);
    const p = await ac.perms(projectId);
    if (!seesProject(p)) return null;
    const folders = [...(await ac.folders()).values()].filter((f) => f.projectId === projectId);
    const open = new Set<Id<'folders'>>();
    for (const f of folders) if (await ac.open(f._id)) open.add(f._id);
    // Each open folder is read by its own id, so nothing elsewhere in the project can crowd it out.
    const out: (typeof filed.type)[] = [];
    for (const folderId of open) {
      if (p.chat !== 'none') {
        const rows = await ctx.db.query('channels').withIndex('by_folderId', (q) => q.eq('folderId', folderId)).take(FOLDER_CONTENTS);
        for (const c of rows) if (!c.archivedAt) out.push({ kind: 'channel', id: c._id, folderId, title: c.name });
      }
      if (p.issues !== 'none') {
        const rows = await ctx.db.query('issues').withIndex('by_folderId', (q) => q.eq('folderId', folderId)).take(FOLDER_CONTENTS);
        for (const i of rows) out.push({ kind: 'issue', id: i._id, folderId, title: i.title, key: `${project.key}-${i.number}`, status: i.status });
      }
      if (p.docs !== 'none') {
        // A top page is filed here; its child pages go wherever it is.
        const rows = await ctx.db.query('docs').withIndex('by_folderId', (q) => q.eq('folderId', folderId)).take(FOLDER_CONTENTS);
        for (const d of rows) if (!d.databaseRowId && !d.databaseTemplateId && !d.archived && !d.parentId) out.push({ kind: 'doc', id: d._id, folderId, title: d.title, icon: d.icon, status: shownStatus(d, Date.now()), docType: d.docType ?? 'note', updatedAt: d.updatedAt });
        const databases = await ctx.db.query('databases').withIndex('by_folderId', (q) => q.eq('folderId', folderId)).take(FOLDER_CONTENTS);
        for (const d of databases) if (!d.archived) out.push({ kind: 'database', id: d._id, folderId, title: d.name, icon: d.icon, rowCount: d.rowCount });
      }
      if (p.boards !== 'none') {
        const rows = await ctx.db.query('boards').withIndex('by_folderId', (q) => q.eq('folderId', folderId)).take(FOLDER_CONTENTS);
        for (const b of rows) if (!b.archived) out.push({ kind: 'board', id: b._id, folderId, title: b.name });
      }
    }
    return out;
  },
});

/** For the access dialog: who could be given a folder (everyone who sees the project and its parent folder), and who has it. */
export const audience = query({
  args: { folderId: v.id('folders') },
  returns: v.union(
    v.null(),
    v.object({
      folder: schema.doc('folders'),
      inherited: v.boolean(), // its parent folder is already restricted
      people: v.array(
        v.object({
          _id: v.id('members'),
          name: v.string(),
          kind: v.union(v.literal('human'), v.literal('agent')),
          role: v.string(),
          avatarUrl: v.optional(v.string()),
          always: v.boolean(), // an owner or admin
          chosen: v.boolean(),
          // An agent's device owner: it can be let in only with them (or when they are an owner or admin).
          ownerId: v.optional(v.id('members')),
          ownerName: v.optional(v.string()),
          // An archived agent already let in. It is listed so a save can take it out, and is never offered afresh.
          archived: v.optional(v.boolean()),
        }),
      ),
    }),
  ),
  handler: async (ctx, { folderId }) => {
    const row = await ctx.db.get('folders', folderId);
    if (!row) return null;
    const me = await memberOf(ctx, row.workspaceId);
    if (!me || !isAdmin(me)) return null;
    const ac = access(ctx, me);
    const all = await ac.folders();
    const above = audienceOf(all, row.parentId);
    const people: { _id: Id<'members'>; name: string; kind: Doc<'members'>['kind']; role: string; avatarUrl?: string; always: boolean; chosen: boolean; ownerId?: Id<'members'>; ownerName?: string; archived?: boolean }[] = [];
    const eligible = new Set<Id<'members'>>();
    const owners = new Map<Id<'members'>, Doc<'members'>>();
    for (const kind of ['human', 'agent'] as const) {
      // Members who could not be let in are passed over without using up the 500.
      const { rows } = await takeVisible(currentMembers(ctx, row.workspaceId, kind), 500, async (m) => {
        const always = isAdmin(m);
        if (!always && above !== 'all' && !above.has(m._id)) return false;
        if (!always && !seesProject(await access(ctx, m).perms(row.projectId))) return false;
        if (kind === 'human') return true;
        // Only agents whose device owner could be let in too (humans come first, so they are known).
        const owner = (await deviceFor(ctx, m))?.owner;
        if (!owner || (!isAdmin(owner) && !eligible.has(owner._id))) return false;
        owners.set(m._id, owner);
        return true;
      });
      for (const m of rows) {
        const always = isAdmin(m);
        const owner = owners.get(m._id);
        eligible.add(m._id);
        const user = m.userId ? await ctx.db.get('users', m.userId) : null;
        people.push({
          _id: m._id,
          name: m.name,
          kind,
          role: m.role,
          avatarUrl: user?.avatarUrl,
          always,
          chosen: always || !row.restrictedTo || row.restrictedTo.includes(m._id),
          ...(owner && !isAdmin(owner) ? { ownerId: owner._id, ownerName: owner.name } : {}),
        });
      }
    }
    for (const id of row.restrictedTo ?? []) {
      const m = await ctx.db.get('members', id);
      if (!m || m.removed || !m.archivedAt || m.workspaceId !== row.workspaceId) continue;
      const owner = (await deviceFor(ctx, m))?.owner;
      people.push({
        _id: m._id,
        name: m.name,
        kind: m.kind,
        role: m.role,
        always: false,
        chosen: true,
        archived: true,
        ...(owner && !isAdmin(owner) ? { ownerId: owner._id, ownerName: owner.name } : {}),
      });
    }
    return { folder: row, inherited: above !== 'all', people };
  },
});
