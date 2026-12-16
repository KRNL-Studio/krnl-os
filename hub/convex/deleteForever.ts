import { v } from 'convex/values';
import type { Infer } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id, TableNames } from './_generated/dataModel';
import {
  access,
  activeDeletion,
  assertCanAt,
  docPlace,
  fail,
  isAdmin,
  partiesOf,
  requireMember,
  sealedRun,
  visibleProjectIds,
  workspaceKeyOf,
  WORKSPACE_KEY_DECIDES,
} from './lib/access';
import type { Feature, Place } from './lib/access';
import { census, purge, PURGE_BATCH, CENSUS_ROWS } from './lib/purge';
import { eachOnce, MANY_MAX, manyV } from './lib/many';
import { updateFor } from './databases';
import { displayValue } from '../shared/databases';
import { databaseDescendants } from '../server/engine/runtime';
import { linksOf } from './whatChanged';
import { linkOf } from './whatsTrue';
import { sending } from './lib/releaseFeeds';
import { stalled } from './lib/moves';
import { assertMayLeaveFamily, leaveFamily } from './lib/subIssues';

/*
 * Delete forever (KOB-35): how a person, or an agent outside a run, removes something for good. Each kind
 * has its rule for who may (`rightTo`), and the person types its name to confirm. The walk that removes it,
 * and everything beneath it, is lib/purge.ts. Archiving stays the step that can be undone.
 */

export const target = v.union(
  v.object({ kind: v.literal('doc'), id: v.id('docs') }),
  v.object({ kind: v.literal('database'), id: v.id('databases') }),
  v.object({ kind: v.literal('row'), id: v.id('databaseRows') }),
  v.object({ kind: v.literal('board'), id: v.id('boards') }),
  v.object({ kind: v.literal('channel'), id: v.id('channels') }),
  v.object({ kind: v.literal('issue'), id: v.id('issues') }),
  v.object({ kind: v.literal('project'), id: v.id('projects') }),
);
export type Target = Infer<typeof target>;

export const IN_A_RUN = 'A run cannot delete anything for good. Archive it instead, or ask a person to delete it.';
const SOMEONE_ELSES_RUN =
  'A run someone else started is going on this device, so nothing can be deleted for good from it until that run ends.';

/** The same rule for an owner's or admin's other decisions an agent makes as its device's owner (KOB-9): roles, who
 *  sees a folder or channel, workspace settings, Releases, GitHub and dev mode sites. */
export const DECIDE_IN_A_RUN = 'This is an owner’s or admin’s decision, which a run cannot make. Ask a person, or do it outside a run.';
const DECIDE_SOMEONE_ELSES_RUN =
  'A run someone else started is going on this device, so it cannot make an owner’s or admin’s decision until that run ends.';

type Item = { row: Doc<TableNames>; name: string; workspaceId: Doc<'workspaces'>['_id'] };

/** The thing a target names, and the name a person types to confirm. Null when it is gone. */
async function itemOf(ctx: QueryCtx, t: Target): Promise<Item | null> {
  switch (t.kind) {
    case 'doc': {
      const row = await ctx.db.get('docs', t.id);
      return row && { row, name: row.title, workspaceId: row.workspaceId };
    }
    case 'database': {
      const row = await ctx.db.get('databases', t.id);
      return row && { row, name: row.name, workspaceId: row.workspaceId };
    }
    case 'row': {
      const row = await ctx.db.get('databaseRows', t.id);
      const database = row && (await ctx.db.get('databases', row.databaseId));
      if (!row || !database) return null;
      const title = database.properties.find((p) => p.type === 'title');
      return { row, name: (title && displayValue(row.values[title.id])) || 'Untitled', workspaceId: row.workspaceId };
    }
    case 'board': {
      const row = await ctx.db.get('boards', t.id);
      return row && { row, name: row.name, workspaceId: row.workspaceId };
    }
    case 'channel': {
      const row = await ctx.db.get('channels', t.id);
      return row && { row, name: `#${row.name}`, workspaceId: row.workspaceId };
    }
    case 'issue': {
      const row = await ctx.db.get('issues', t.id);
      const project = row && (await ctx.db.get('projects', row.projectId));
      return row && { row, name: project ? `${project.key}-${row.number}` : row.title, workspaceId: row.workspaceId };
    }
    case 'project': {
      const row = await ctx.db.get('projects', t.id);
      return row && { row, name: row.name, workspaceId: row.workspaceId };
    }
  }
}

/**
 * Whose say a deletion takes: a person's own; for an agent, its device owner's. An agent in a run never
 * deletes for good, and neither does one whose device holds a run someone else started. Deleting a chat
 * message is for good too, so the agent API's delete_message asks here as well.
 */
export async function deciderFor(ctx: QueryCtx, me: Doc<'members'>, why: 'delete' | 'decide' = 'delete'): Promise<Doc<'members'>> {
  if (me.kind === 'human') return me;
  if (await workspaceKeyOf(ctx, me)) fail('forbidden', WORKSPACE_KEY_DECIDES);
  const [inRun, theirs] = why === 'delete' ? [IN_A_RUN, SOMEONE_ELSES_RUN] : [DECIDE_IN_A_RUN, DECIDE_SOMEONE_ELSES_RUN];
  if (sealedRun(ctx, me)) fail('forbidden', inRun);
  const [owner, ...starters] = await partiesOf(ctx, me);
  if (!owner) fail('forbidden', inRun);
  if (starters.length) fail('forbidden', theirs);
  return owner;
}

const FEATURE: Record<Exclude<Target['kind'], 'project'>, Feature> = {
  doc: 'docs',
  database: 'docs',
  row: 'docs',
  board: 'boards',
  channel: 'chat',
  issue: 'issues',
};

/** Where the thing is filed, for access. A page inherits its parent's folder, and a row its database's. */
async function placeOf(ctx: QueryCtx, me: Doc<'members'>, t: Target, item: Item): Promise<Place> {
  if (t.kind === 'doc') {
    const place = await access(ctx, me).docPlace(item.row as Doc<'docs'>);
    return place._id === t.id ? { ...place, _id: undefined } : place;
  }
  if (t.kind === 'row') {
    const database = await ctx.db.get('databases', (item.row as Doc<'databaseRows'>).databaseId);
    if (!database || database.archived) fail('not_found', 'No such row');
    return database;
  }
  if (t.kind === 'project') return { projectId: t.id };
  const { projectId, folderId } = item.row as Place;
  return { projectId, folderId };
}

/** Whether `me` can see the thing at all. Something they cannot see is not there for them. */
async function sees(ctx: QueryCtx, me: Doc<'members'>, t: Target, item: Item) {
  if (t.kind === 'project') {
    const visible = await visibleProjectIds(ctx, me);
    return visible === 'all' || visible.has(t.id);
  }
  return await assertCanAt(ctx, me, await placeOf(ctx, me, t, item), FEATURE[t.kind], 'view', t.kind).then(
    () => true,
    () => false,
  );
}

/**
 * Refuses unless `me` may delete this for good.
 * - Docs, databases, boards and issues: whoever made it, or an owner or admin, with edit access where it is.
 * - Channels: owners and admins. Every room keeps its general channel.
 * - Projects: owners and admins, once the project is archived and nothing in what changed? is linked to it.
 */
async function rightTo(ctx: QueryCtx, me: Doc<'members'>, t: Target, item: Item) {
  const person = await deciderFor(ctx, me);
  const admin = isAdmin(person);
  if (t.kind === 'project') {
    const project = item.row as Doc<'projects'>;
    if (!admin) fail('forbidden', 'Only an owner or admin can delete a project');
    const log = await activeDeletion(ctx, t.id);
    if (project.deletingAt || log) {
      // Asking again carries on a deletion whose next batch failed; one still going is left to finish.
      if (log && !(await stalled(ctx, log.next))) fail('bad_request', 'It is being deleted for good already');
      return;
    }
    if (project.status !== 'archived') fail('bad_request', 'Archive the project first. Archiving can be undone.');
    if (project.moving)
      fail(
        'bad_request',
        'Its docs, databases and boards are still moving to another project. Try again once they are there.',
      );
    if (project.movingIn)
      fail(
        'bad_request',
        'Docs, databases and boards are still moving into this project. Try again once they are there.',
      );
    if (linksOf(project).length)
      fail('bad_request', 'Unlink the project’s what changed? products first, so their tokens are revoked');
    if (project.whatChangedLease && project.whatChangedLease.until > Date.now())
      fail('bad_request', 'A change to its what changed? products is still going. Try again in a minute.');
    if (project.whatChangedOpen?.length)
      fail(
        'bad_request',
        'An Enable releases did not finish, and what changed? may still hold a token for it. KRNL OS is revoking it: try again later.',
      );
    if (await linkOf(ctx, project._id)) fail('bad_request', 'Unlink the project’s docs first, on its Docs page, so the token is revoked');
    if (project.whatsTrueLease && project.whatsTrueLease.until > Date.now())
      fail('bad_request', 'A change to its docs link is still going. Try again in a minute.');
    return;
  }
  await assertCanAt(ctx, me, await placeOf(ctx, me, t, item), FEATURE[t.kind], 'edit', t.kind);
  if (t.kind === 'channel') {
    if (!admin) fail('forbidden', 'Only an owner or admin can delete a channel');
    if ((item.row as Doc<'channels'>).name === 'general') fail('bad_request', 'Every room keeps its general channel');
  } else if (t.kind === 'doc') {
    const doc = item.row as Doc<'docs'>;
    if (doc.databaseRowId || doc.databaseTemplateId)
      fail('bad_request', 'A database page goes with its row or template, not on its own');
  }
  if (t.kind === 'row' && (await ctx.db.get('databases', (item.row as Doc<'databaseRows'>).databaseId))?.conversion)
    fail('conflict', 'A property is being converted. Try again when it finishes.');
  const made =
    t.kind === 'issue'
      ? (item.row as Doc<'issues'>).creatorId
      : (item.row as { createdBy?: Doc<'members'>['_id'] }).createdBy;
  if (!admin && made !== me._id && made !== person._id)
    fail('forbidden', `Only whoever made this ${t.kind}, or an owner or admin, can delete it for good`);
  const log = await activeDeletion(ctx, t.id);
  if (log && !(await stalled(ctx, log.next))) fail('bad_request', 'It is being deleted for good already');
}

/** How a table's rows are named in "what goes". A table with no words here is counted as other records. */
const WORDS: Partial<Record<TableNames, [string, string]>> = {
  docs: ['page', 'pages'],
  docRevisions: ['revision', 'revisions'],
  databases: ['database', 'databases'],
  databaseRows: ['row', 'rows'],
  databaseComments: ['comment', 'comments'],
  databaseViews: ['view', 'views'],
  databaseForms: ['form', 'forms'],
  boards: ['board', 'boards'],
  boardComments: ['comment', 'comments'],
  channels: ['channel', 'channels'],
  messages: ['message', 'messages'],
  issues: ['issue', 'issues'],
  issueActivity: ['comment or change', 'comments and changes'],
  folders: ['folder', 'folders'],
  pins: ['pin', 'pins'],
  runs: ['run', 'runs'],
  sites: ['site', 'sites'],
  githubRepos: ['GitHub repository link', 'GitHub repository links'],
  githubLinks: ['GitHub pull request link', 'GitHub pull request links'],
  changelogEntries: ['changelog entry', 'changelog entries'],
  grants: ['project access grant', 'project access grants'],
  roomCodes: ['room code', 'room codes'],
};

const preview = v.object({
  kind: v.string(),
  name: v.string(),
  /** Why this person cannot delete it for good; absent when they can. */
  refused: v.optional(v.string()),
  /** What goes with it, largest first, in words. */
  goes: v.array(v.object({ count: v.number(), words: v.string() })),
  files: v.number(),
  /** The counts stopped short: there is at least this much. */
  more: v.boolean(),
  /** The first pages beneath it, by title. */
  pages: v.array(v.string()),
  /** What stays, said plainly. */
  stays: v.array(v.string()),
  /** A project's what changed? links, for an owner or admin to unlink first. Only they are told this and `deleting`. */
  links: v.optional(
    v.array(
      v.object({ productId: v.string(), name: v.union(v.string(), v.null()), slug: v.union(v.string(), v.null()) }),
    ),
  ),
  /** A project that is being deleted for good already. */
  deleting: v.optional(v.boolean()),
});

const STAYS: Partial<Record<Target['kind'], string[]>> = {
  issue: ['Chat messages about it stay in their channels.', 'Any sub-issues stay as issues of their own.'],
  project: [
    'The GitHub installation stays with the workspace. Only this project’s repository links go.',
    'Any what changed? product stays in what changed?. Its link to this project was removed when it was unlinked.',
  ],
};

/** What deleting this for good would take, for the confirm dialog. Null when it is gone or out of reach. */
export const whatGoes = query({
  args: { target },
  returns: v.union(v.null(), preview),
  handler: async (ctx, { target: t }): Promise<Infer<typeof preview> | null> => {
    const item = await itemOf(ctx, t);
    if (!item) return null;
    const me = await requireMember(ctx, item.workspaceId).catch(() => null);
    if (!me || !(await sees(ctx, me, t, item))) return null;
    let refused: string | undefined;
    try {
      await rightTo(ctx, me, t, item);
    } catch (e) {
      refused = (e as { data?: { message?: string } }).data?.message ?? 'You cannot delete this for good';
    }
    // A project's dialog settles its links first, and stops offering to once it is going. It reads them here, from a
    // query that says so rather than failing when another tab starts the deletion. Only an owner or admin, who may
    // delete a project, is told either.
    const project = t.kind === 'project' ? (item.row as Doc<'projects'>) : undefined;
    const settle =
      project && isAdmin(await deciderFor(ctx, me))
        ? {
            deleting: project.deletingAt !== undefined || !!(await activeDeletion(ctx, project._id)),
            links: linksOf(project).map((l) => ({
              productId: l.productId,
              name: l.name ?? null,
              slug: l.slug ?? null,
            })),
          }
        : {};
    // The count walks beneath the thing whatever folders shut the reader out of, so only someone who may delete
    // it is told what it holds: an owner or admin for a project, who sees every folder; edit access where it is
    // for the rest, whose contents are filed where it is.
    if (refused)
      return {
        kind: t.kind,
        name: item.name,
        refused,
        goes: [],
        files: 0,
        more: false,
        pages: [],
        stays: [],
        ...settle,
      };
    const counted = await countFor(ctx, t);
    return {
      kind: t.kind,
      name: item.name,
      goes: inWords(counted.rows),
      files: counted.files,
      more: counted.more,
      pages: counted.pages,
      stays: STAYS[t.kind] ?? [],
      ...settle,
    };
  },
});

/** What deleting `t` takes, read as the purge walks. A row's sub-items go with it, as pages beneath a page do. */
async function countFor(ctx: QueryCtx, t: Target, limit?: number) {
  const counted = await census(ctx, t, limit);
  if (t.kind === 'row') {
    const row = (await ctx.db.get('databaseRows', t.id))!;
    const below = await databaseDescendants(row.databaseId, row._id);
    if (below.length) counted.rows.databaseRows = (counted.rows.databaseRows ?? 0) + below.length;
  }
  return counted;
}

/** Counts by table, largest first, in words. A table with no words of its own is counted as other records. */
function inWords(rows: Partial<Record<TableNames, number>>) {
  let other = 0;
  const goes: { count: number; words: string }[] = [];
  for (const [table, count] of Object.entries(rows) as [TableNames, number][]) {
    const words = WORDS[table];
    if (words) goes.push({ count, words: count === 1 ? words[0] : words[1] });
    else other += count;
  }
  goes.sort((a, b) => b.count - a.count);
  if (other) goes.push({ count: other, words: other === 1 ? 'other record' : 'other records' });
  return goes;
}

/** The thing, once `me` can see it and may delete it for good. */
async function allowed(ctx: MutationCtx, me: Doc<'members'>, t: Target) {
  const item = await itemOf(ctx, t);
  if (!item || item.workspaceId !== me.workspaceId || !(await sees(ctx, me, t, item)))
    fail('not_found', `No such ${t.kind}`);
  await rightTo(ctx, me, t, item);
  if (t.kind === 'issue') await assertMayLeaveFamily(ctx, me, item.row as Doc<'issues'>);
  return item;
}

/** Shared by the app and the agent API: checks the rule and the typed name, then starts the purge. */
export async function deleteForeverFor(ctx: MutationCtx, me: Doc<'members'>, t: Target, confirm: string) {
  const item = await allowed(ctx, me, t);
  if (confirm.trim() !== item.name.trim()) fail('bad_request', `Type ${item.name} to delete it for good`);
  return await deleteAllowed(ctx, me, t, item);
}

/** Starts the purge of something `me` may delete, within `budget` when one call deletes several. */
async function deleteAllowed(ctx: MutationCtx, me: Doc<'members'>, t: Target, item: Item, budget?: { left: number }) {
  const log = await activeDeletion(ctx, t.id);
  if (t.kind === 'project') {
    // A project can take more than one call to go. Until it has, it is closed to everyone (lib/access.ts) and nothing
    // restores it or moves into it. Asked again after a batch failed, it carries on from its log.
    const project = item.row as Doc<'projects'>;
    // Unlinking a product does not stop a change GitHub sent it a moment before, and it must not reach what changed?
    // once the project is going. Its links are gone by now, so nothing new starts.
    const until = !project.deletingAt && !log && (await sending(ctx, project._id));
    const left = until ? until - Date.now() : 0;
    if (left > 0) {
      const minutes = Math.ceil(left / 60_000);
      fail(
        'bad_request',
        `A change from GitHub may still be on its way to what changed?. Try again in ${minutes === 1 ? 'a minute' : `${minutes} minutes`}.`,
      );
    }
    const progress = await purge(ctx, t, { by: me._id, deletionId: log?._id, budget });
    if (!progress.done)
      await ctx.db.patch('projects', t.id, {
        deletingAt: project.deletingAt ?? Date.now(),
        deletionId: progress.deletionId,
      });
    return { done: progress.done };
  }
  // Its parent counts one fewer, and its sub-issues stay as issues of their own.
  if (t.kind === 'issue' && !log) await leaveFamily(ctx, item.row as Doc<'issues'>, me, 'deleted for good');
  if (t.kind === 'row') return await deleteRow(ctx, me, item.row as Doc<'databaseRows'>, budget);
  const done = await purge(ctx, t, { by: me._id, deletionId: log?._id, budget });
  return { done: done.done };
}

/**
 * A row goes with its sub-items. Each is archived first, as Archive does it, so other rows' relations to it are taken
 * out and the database counts one fewer; then the deepest go first, each a purge of its own.
 */
async function deleteRow(ctx: MutationCtx, me: Doc<'members'>, row: Doc<'databaseRows'>, budget?: { left: number }) {
  const database = (await ctx.db.get('databases', row.databaseId))!;
  const batchId = crypto.randomUUID();
  const below = (await databaseDescendants(database._id, row._id)).sort(
    (a, b) => (b.ancestors?.length ?? 0) - (a.ancestors?.length ?? 0),
  );
  const ids = [...below.map(r => r._id as Id<'databaseRows'>), row._id];
  const places = new Map<Id<'databaseRows'>, Place & { docId: Id<'docs'> }>();
  for (const id of ids) {
    const before = await ctx.db.get('databaseRows', id);
    const page = !before?.archived && before?.pageId && await ctx.db.get('docs', before.pageId);
    if (page && !page.parentId && !page.databaseTemplateId && page.databaseRowId === id && page.workspaceId === database.workspaceId
      && page.projectId === database.projectId && !database.archived) {
      const { projectId, folderId } = await docPlace(ctx, page);
      places.set(id, { docId: page._id, projectId, folderId });
    }
  }
  if (!row.archived) await updateFor(ctx, me, database, row._id, {}, batchId, undefined, true, true);
  for (const id of ids.slice(0, -1))
    if (!(await ctx.db.get('databaseRows', id))?.archived)
      await updateFor(ctx, me, database, id, {}, batchId, undefined, true, true);
  let done = true;
  for (const id of ids)
    done = (await purge(ctx, { kind: 'row', id }, { by: me._id, budget, rowPlace: places.get(id) })).done && done;
  return { done };
}

/** Deletes a doc, database, database row, board, channel, issue or archived project for good, with everything in it. */
export const remove = mutation({
  args: { target, confirm: v.string() },
  returns: v.object({ done: v.boolean() }),
  handler: async (ctx, { target: t, confirm }) => {
    const item = await itemOf(ctx, t);
    if (!item) fail('not_found', `No such ${t.kind}`);
    return await deleteForeverFor(ctx, await requireMember(ctx, item.workspaceId), t, confirm);
  },
});

/**
 * Deletes several things for good at once (KOB-146), each by its own rule; one that may not go is skipped, saying why,
 * and the rest still go. The person types how many, not each name. They share one call's worth of deleting, and what
 * does not fit carries on in the background. Something that went with another of them, a page beneath a page, counts
 * as gone.
 */
export async function removeManyFor(ctx: MutationCtx, me: Doc<'members'>, targets: Target[], confirm: string) {
  await deciderFor(ctx, me);
  const byId = new Map(targets.map((t) => [t.id as string, t]));
  if (confirm.trim() !== String(byId.size))
    fail('bad_request', `Type ${byId.size} to delete ${byId.size === 1 ? 'it' : `all ${byId.size}`} for good`);
  const there = new Set<string>();
  if (byId.size <= MANY_MAX) for (const [id, t] of byId) if (await itemOf(ctx, t)) there.add(id);
  const budget = { left: PURGE_BATCH };
  let going = 0;
  const r = await eachOnce([...byId.keys()], 'things', async (id) => {
    const t = byId.get(id)!;
    if (there.has(id) && !(await itemOf(ctx, t))) return;
    const { done } = await deleteAllowed(ctx, me, t, await allowed(ctx, me, t), budget);
    if (!done) going++;
  });
  return { ...r, going };
}

export const removeMany = mutation({
  args: { workspaceId: v.id('workspaces'), targets: v.array(target), confirm: v.string() },
  returns: v.object({ ...manyV.fields, going: v.number() }),
  handler: async (ctx, { workspaceId, targets, confirm }) =>
    await removeManyFor(ctx, await requireMember(ctx, workspaceId), targets, confirm),
});

/** What deleting several for good would take, for the confirm dialog: each one's name and, when it may not go, why;
 *  then what goes with those that may, counted together up to CENSUS_ROWS. Something gone or out of sight is left out. */
export const whatGoesMany = query({
  args: { workspaceId: v.id('workspaces'), targets: v.array(target) },
  returns: v.union(
    v.null(),
    v.object({
      items: v.array(v.object({ id: v.string(), name: v.string(), refused: v.optional(v.string()) })),
      goes: v.array(v.object({ count: v.number(), words: v.string() })),
      files: v.number(),
      more: v.boolean(),
    }),
  ),
  handler: async (ctx, { workspaceId, targets }) => {
    const me = await requireMember(ctx, workspaceId).catch(() => null);
    if (!me || targets.length > MANY_MAX) return null;
    const items: { id: string; name: string; refused?: string }[] = [];
    const rows: Partial<Record<TableNames, number>> = {};
    let files = 0;
    let more = false;
    let left = CENSUS_ROWS;
    for (const t of new Map(targets.map((t) => [t.id as string, t])).values()) {
      const item = await itemOf(ctx, t);
      if (!item || item.workspaceId !== workspaceId || !(await sees(ctx, me, t, item))) continue;
      try {
        await rightTo(ctx, me, t, item);
      } catch (e) {
        items.push({ id: t.id, name: item.name, refused: (e as { data?: { message?: string } }).data?.message ?? 'You cannot delete this for good' });
        continue;
      }
      items.push({ id: t.id, name: item.name });
      if (left <= 0) {
        more = true;
        continue;
      }
      const counted = await countFor(ctx, t, left);
      for (const [table, count] of Object.entries(counted.rows) as [TableNames, number][]) {
        rows[table] = (rows[table] ?? 0) + count;
        left -= count;
      }
      files += counted.files;
      more ||= counted.more;
    }
    return { items, goes: inWords(rows), files, more };
  },
});
