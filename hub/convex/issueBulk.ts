import { ConvexError, v } from 'convex/values';
import { mutation } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { issueStatus } from './schema';
import { access, assertCanAt, atLeast, currentMembers, fail, isAdmin, requireMember } from './lib/access';
import { visibleFolder } from './folders';
import { addActivity } from './lib/issueActivity';
import { takeVisible } from './lib/scan';
import { queueHolds } from './lib/workQueueState';
import { nextRank, tellAll, updateIssue, validAssignee, type Told, type UpdateIssueArgs } from './issues';
import { BULK_MAX } from '../shared/bulk';

// Changing many issues at once (KOB-52). Each issue is changed as it would be alone, with its own checks and its own
// lines on its activity; one that cannot be changed is skipped and said why, and never fails the rest.

const skip = v.object({ issueId: v.id('issues'), reason: v.string() });
type Skip = typeof skip.type;

/** What an issue's bulk change can set, as it was or as it is now. */
const fields = v.object({
  status: issueStatus,
  priority: v.number(),
  assigneeId: v.union(v.id('members'), v.null()),
  dueDate: v.union(v.string(), v.null()),
  labels: v.array(v.string()),
});
type Fields = typeof fields.type;
const FIELDS = ['status', 'priority', 'assigneeId', 'dueDate', 'labels'] as const;
const fieldsOf = (i: Doc<'issues'>): Fields => ({
  status: i.status,
  priority: i.priority,
  assigneeId: i.assigneeId ?? null,
  dueDate: i.dueDate ?? null,
  labels: i.labels,
});
const same = (a: Fields[keyof Fields], b: Fields[keyof Fields]) =>
  Array.isArray(a) && Array.isArray(b) ? a.join() === b.join() : a === b;

/** Why one issue of many was left as it was: what changing it alone would have said, though never more than that
 *  the person cannot edit it. Anything but a refusal is a fault, and fails the whole call. */
function reason(e: unknown): string {
  if (!(e instanceof ConvexError)) throw e;
  const { code, message } = e.data as { code?: string; message?: string };
  return code === 'not_found' || code === 'forbidden' ? 'you can’t edit it' : (message ?? 'it was refused');
}

/** Each id once, at most BULK_MAX. */
function idsOf(ids: Id<'issues'>[]) {
  const unique = [...new Set(ids)];
  if (unique.length > BULK_MAX) fail('bad_request', `Change at most ${BULK_MAX} issues at once, not ${unique.length}`);
  return unique;
}

/** Sets the same things on many issues. Labels can be added or taken off, leaving the others an issue has. Returns
 *  each changed issue as it was and as it is now, for Undo. */
export const update = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    issueIds: v.array(v.id('issues')),
    status: v.optional(issueStatus),
    priority: v.optional(v.number()),
    assigneeId: v.optional(v.union(v.id('members'), v.null())),
    dueDate: v.optional(v.union(v.string(), v.null())),
    addLabels: v.optional(v.array(v.string())),
    removeLabels: v.optional(v.array(v.string())),
  },
  returns: v.object({
    updated: v.number(),
    skipped: v.array(skip),
    undo: v.array(v.object({ issueId: v.id('issues'), before: fields, after: fields })),
  }),
  handler: async (ctx, { workspaceId, issueIds, addLabels, removeLabels, ...set }) => {
    const me = await requireMember(ctx, workspaceId);
    if (Object.values(set).every((x) => x === undefined) && !addLabels?.length && !removeLabels?.length)
      fail('bad_request', 'Choose what to change');
    const off = new Set((removeLabels ?? []).map((l) => l.trim().toLowerCase()));
    const told: Told = { assigned: [], done: [] };
    const skipped: Skip[] = [];
    const undo: { issueId: Id<'issues'>; before: Fields; after: Fields }[] = [];
    for (const issueId of idsOf(issueIds)) {
      const was = await ctx.db.get('issues', issueId);
      const change: UpdateIssueArgs = { ...set };
      if (was && (addLabels?.length || off.size))
        change.labels = [...was.labels, ...(addLabels ?? [])].filter((l) => !off.has(l.trim().toLowerCase()));
      try {
        await updateIssue(ctx, me, issueId, change, false, told);
      } catch (e) {
        skipped.push({ issueId, reason: reason(e) });
        continue;
      }
      const now = (await ctx.db.get('issues', issueId))!;
      const before = fieldsOf(was!);
      const after = fieldsOf(now);
      if (FIELDS.some((f) => !same(before[f], after[f]))) undo.push({ issueId, before, after });
    }
    await tellAll(ctx, me, told);
    return { updated: undo.length, skipped, undo };
  },
});

/** Puts back what a bulk change set, issue by issue. Something changed since on an issue is kept, and counted. */
export const undo = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    items: v.array(v.object({ issueId: v.id('issues'), before: fields, after: fields })),
  },
  returns: v.object({ restored: v.number(), kept: v.number(), skipped: v.array(skip) }),
  handler: async (ctx, { workspaceId, items }) => {
    const me = await requireMember(ctx, workspaceId);
    if (items.length > BULK_MAX) fail('bad_request', `Undo at most ${BULK_MAX} issues at once, not ${items.length}`);
    const told: Told = { assigned: [], done: [] };
    const skipped: Skip[] = [];
    let restored = 0;
    let kept = 0;
    for (const { issueId, before, after } of items) {
      const issue = await ctx.db.get('issues', issueId);
      if (!issue) {
        skipped.push({ issueId, reason: 'it was deleted' });
        continue;
      }
      const now = fieldsOf(issue);
      const back: UpdateIssueArgs = {};
      for (const f of FIELDS) {
        if (same(before[f], after[f])) continue;
        if (same(now[f], after[f])) Object.assign(back, { [f]: before[f] });
        else kept++;
      }
      if (!Object.keys(back).length) continue;
      try {
        await updateIssue(ctx, me, issueId, back, false, told);
        restored++;
      } catch (e) {
        skipped.push({ issueId, reason: reason(e) });
      }
    }
    await tellAll(ctx, me, told);
    return { restored, kept, skipped };
  },
});

/** The most members whose access a move compares. A workspace bigger than this moves issues across projects only
 *  through an owner or admin. */
const VIEWERS_READ = 2000;

/** Everyone who can see issues filed at a place, or null when there are too many members to tell. */
async function viewers(
  ctx: QueryCtx,
  workspaceId: Id<'workspaces'>,
  projectId: Id<'projects'>,
  folderId: Id<'folders'> | undefined,
) {
  const out = new Set<Id<'members'>>();
  for (const kind of ['human', 'agent'] as const) {
    const { rows, truncated } = await takeVisible(
      currentMembers(ctx, workspaceId, kind),
      VIEWERS_READ,
      async (m) => {
        const theirs = access(ctx, m);
        return atLeast((await theirs.perms(projectId)).issues, 'view') && (await theirs.open(folderId));
      },
      VIEWERS_READ,
    );
    if (truncated) return null;
    for (const m of rows) out.add(m._id);
  }
  return out;
}

const WIDER = 'More people would see it there, which only an owner or admin can allow. Ask an admin.';

/** Moves one issue to `folderId` in `project`, as `me`, whose rights there are checked already. It takes the
 *  project's next number, and its old key keeps finding it (lib/issueKeys.ts). Its activity, description history, files
 *  and GitHub links go with it; an assignee who cannot see it there is taken off. `there` is who can see it there. */
async function moveIssue(
  ctx: MutationCtx,
  me: Doc<'members'>,
  issueId: Id<'issues'>,
  projectId: Id<'projects'>,
  folderId: Id<'folders'> | undefined,
  there: () => Promise<Set<Id<'members'>> | null>,
) {
  const issue = await ctx.db.get('issues', issueId);
  if (!issue || issue.workspaceId !== me.workspaceId) fail('not_found', 'No such issue');
  await assertCanAt(ctx, me, issue, 'issues', 'edit', 'issue');
  const project = (await ctx.db.get('projects', projectId))!;
  if (issue.projectId === project._id) fail('bad_request', `it is in ${project.name} already`);
  if (await queueHolds(ctx, issue)) fail('conflict', 'it is part of open Work queue jobs');
  if (
    await ctx.db
      .query('pins')
      .withIndex('by_issueId', (q) => q.eq('issueId', issue._id))
      .first()
  )
    fail('bad_request', 'it was pinned on a site, which stays in its project');
  if (!isAdmin(me)) {
    const here = await viewers(ctx, me.workspaceId, issue.projectId, issue.folderId);
    const wanted = await there();
    // Its own code: the person may edit it, so the reason can be said in full.
    if (!here || !wanted || [...wanted].some((m) => !here.has(m))) fail('wider', WIDER);
  }
  const from = (await ctx.db.get('projects', issue.projectId))!;
  const number = project.nextIssueNumber;
  await ctx.db.patch('projects', project._id, { nextIssueNumber: number + 1 });
  let assigneeId = issue.assigneeId;
  let unassigned: string | undefined;
  if (assigneeId) {
    try {
      await validAssignee(ctx, project, folderId, assigneeId);
    } catch (e) {
      reason(e);
      unassigned = (await ctx.db.get('members', assigneeId))?.name ?? 'its assignee';
      assigneeId = undefined;
    }
  }
  await ctx.db.insert('issueMoves', {
    workspaceId: issue.workspaceId,
    projectId: from._id,
    number: issue.number,
    issueId: issue._id,
  });
  const key = `${project.key}-${number}`;
  await ctx.db.patch('issues', issue._id, {
    projectId: project._id,
    number,
    folderId,
    rank: await nextRank(ctx, project._id, issue.status),
    assigneeId,
  });
  for await (const link of ctx.db.query('githubLinks').withIndex('by_issueId', (q) => q.eq('issueId', issue._id)))
    await ctx.db.patch('githubLinks', link._id, { projectId: project._id });
  await addActivity(ctx, issue._id, {
    authorId: me._id,
    kind: 'change',
    body: `moved it from ${from.key}-${issue.number} to ${key}`,
  });
  if (unassigned)
    await addActivity(ctx, issue._id, {
      authorId: me._id,
      kind: 'change',
      body: `unassigned ${unassigned}, who cannot see it in ${project.name}`,
    });
  return key;
}

/** Moves issues to another project, into a folder of it or none. Owners and admins move them anywhere they can edit;
 *  anyone else only where nobody new would see them, as filing in a folder allows. */
export const move = mutation({
  args: { issueIds: v.array(v.id('issues')), projectId: v.id('projects'), folderId: v.optional(v.id('folders')) },
  returns: v.object({ moved: v.array(v.object({ issueId: v.id('issues'), key: v.string() })), skipped: v.array(skip) }),
  handler: async (ctx, { issueIds, projectId, folderId }) => {
    const project = await ctx.db.get('projects', projectId);
    if (!project) fail('not_found', 'No such project');
    const me = await requireMember(ctx, project.workspaceId);
    if (project.status === 'archived')
      fail('bad_request', `${project.name} is archived. Restore it to move issues into it.`);
    if (folderId) await visibleFolder(access(ctx, me), folderId, project._id);
    await assertCanAt(ctx, me, { projectId, folderId }, 'issues', 'edit');
    let wanted: Promise<Set<Id<'members'>> | null> | undefined;
    const there = () => (wanted ??= viewers(ctx, me.workspaceId, projectId, folderId));
    const moved: { issueId: Id<'issues'>; key: string }[] = [];
    const skipped: Skip[] = [];
    for (const issueId of idsOf(issueIds)) {
      try {
        moved.push({ issueId, key: await moveIssue(ctx, me, issueId, projectId, folderId, there) });
      } catch (e) {
        skipped.push({ issueId, reason: reason(e) });
      }
    }
    return { moved, skipped };
  },
});
