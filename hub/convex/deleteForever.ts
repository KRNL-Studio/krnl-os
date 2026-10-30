import { v } from 'convex/values';
import type { Infer } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, TableNames } from './_generated/dataModel';
import {
  access,
  assertCanAt,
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
import { census, purge } from './lib/purge';
import { linksOf } from './whatChanged';
import { linkOf } from './whatsTrue';
import { sending } from './lib/releaseFeeds';
import { stalled } from './lib/moves';
import { leaveFamily } from './lib/subIssues';

/*
 * Delete forever (KOB-35): how a person, or an agent outside a run, removes something for good. Each kind
 * has its rule for who may (`rightTo`), and the person types its name to confirm. The walk that removes it,
 * and everything beneath it, is lib/purge.ts. Archiving stays the step that can be undone.
 */

export const target = v.union(
  v.object({ kind: v.literal('doc'), id: v.id('docs') }),
  v.object({ kind: v.literal('database'), id: v.id('databases') }),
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
  board: 'boards',
  channel: 'chat',
  issue: 'issues',
};

/** Where the thing is filed, for access. A page inherits its parent's folder. */
async function placeOf(ctx: QueryCtx, me: Doc<'members'>, t: Target, item: Item): Promise<Place> {
  if (t.kind === 'doc') return await access(ctx, me).docPlace(item.row as Doc<'docs'>);
  if (t.kind === 'project') return { projectId: t.id };
  return item.row as Place;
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
    if (project.deletingAt) {
      // Asking again carries on a deletion whose next batch failed; one still going is left to finish.
      const log = project.deletionId && (await ctx.db.get('deletions', project.deletionId));
      if (log && !log.finishedAt && !(await stalled(ctx, log.next)))
        fail('bad_request', 'It is being deleted for good already');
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
    return;
  }
  if (t.kind === 'doc') {
    const doc = item.row as Doc<'docs'>;
    if (doc.databaseRowId || doc.databaseTemplateId)
      fail('bad_request', 'A database page goes with its row or template, not on its own');
  }
  const made =
    t.kind === 'issue'
      ? (item.row as Doc<'issues'>).creatorId
      : (item.row as { createdBy?: Doc<'members'>['_id'] }).createdBy;
  if (!admin && made !== me._id && made !== person._id)
    fail('forbidden', `Only whoever made this ${t.kind}, or an owner or admin, can delete it for good`);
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
  issue: ['Chat messages about it stay in their channels.'],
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
            deleting: project.deletingAt !== undefined,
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
    const counted = await census(ctx, t);
    let other = 0;
    const goes: { count: number; words: string }[] = [];
    for (const [table, count] of Object.entries(counted.rows) as [TableNames, number][]) {
      const words = WORDS[table];
      if (words) goes.push({ count, words: count === 1 ? words[0] : words[1] });
      else other += count;
    }
    goes.sort((a, b) => b.count - a.count);
    if (other) goes.push({ count: other, words: other === 1 ? 'other record' : 'other records' });
    return {
      kind: t.kind,
      name: item.name,
      goes,
      files: counted.files,
      more: counted.more,
      pages: counted.pages,
      stays: STAYS[t.kind] ?? [],
      ...settle,
    };
  },
});

/** The thing, once `me` can see it and may delete it for good. */
async function allowed(ctx: MutationCtx, me: Doc<'members'>, t: Target) {
  const item = await itemOf(ctx, t);
  if (!item || item.workspaceId !== me.workspaceId || !(await sees(ctx, me, t, item)))
    fail('not_found', `No such ${t.kind}`);
  await rightTo(ctx, me, t, item);
  return item;
}

/** Shared by the app and the agent API: checks the rule and the typed name, then starts the purge. */
export async function deleteForeverFor(ctx: MutationCtx, me: Doc<'members'>, t: Target, confirm: string) {
  const item = await allowed(ctx, me, t);
  if (confirm.trim() !== item.name.trim()) fail('bad_request', `Type ${item.name} to delete it for good`);
  if (t.kind === 'project') {
    // A project can take more than one call to go. Until it has, it is closed to everyone (lib/access.ts) and nothing
    // restores it or moves into it. Asked again after a batch failed, it carries on from its log.
    const project = item.row as Doc<'projects'>;
    // Unlinking a product does not stop a change GitHub sent it a moment before, and it must not reach what changed?
    // once the project is going. Its links are gone by now, so nothing new starts.
    const until = !project.deletingAt && (await sending(ctx, project._id));
    const left = until ? until - Date.now() : 0;
    if (left > 0) {
      const minutes = Math.ceil(left / 60_000);
      fail(
        'bad_request',
        `A change from GitHub may still be on its way to what changed?. Try again in ${minutes === 1 ? 'a minute' : `${minutes} minutes`}.`,
      );
    }
    const log = project.deletionId && (await ctx.db.get('deletions', project.deletionId));
    const progress = await purge(ctx, t, { by: me._id, deletionId: log && !log.finishedAt ? log._id : undefined });
    if (!progress.done)
      await ctx.db.patch('projects', t.id, {
        deletingAt: project.deletingAt ?? Date.now(),
        deletionId: progress.deletionId,
      });
    return { done: progress.done };
  }
  // Its parent counts one fewer, and its sub-issues stay as issues of their own.
  if (t.kind === 'issue') await leaveFamily(ctx, item.row as Doc<'issues'>, me._id, 'deleted for good');
  const done = await purge(ctx, t, { by: me._id });
  return { done: done.done };
}

/** Deletes a doc, database, board, channel, issue or archived project for good, with everything in it. */
export const remove = mutation({
  args: { target, confirm: v.string() },
  returns: v.object({ done: v.boolean() }),
  handler: async (ctx, { target: t, confirm }) => {
    const item = await itemOf(ctx, t);
    if (!item) fail('not_found', `No such ${t.kind}`);
    return await deleteForeverFor(ctx, await requireMember(ctx, item.workspaceId), t, confirm);
  },
});
