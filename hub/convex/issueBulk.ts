import { ConvexError, v } from 'convex/values';
import { mutation } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { issueStatus } from './schema';
import {
  access,
  assertCanAt,
  atLeast,
  currentMembers,
  fail,
  foldersOf,
  isAdmin,
  lastingPerms,
  lets,
  requireMember,
  type Perms,
} from './lib/access';
import { visibleFolder } from './folders';
import { addActivity } from './lib/issueActivity';
import { queueHolds } from './lib/workQueueState';
import { leaveFamily } from './lib/subIssues';
import { nextRank, runsToStart, tellAll, updateIssue, validAssignee, type Told, type UpdateIssueArgs } from './issues';
import { BULK_MAX, MOVE_MAX } from '../shared/bulk';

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
  Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => x === b[i]) : a === b;
/** One issue's part of a bulk change, for Undo: its fields before and after, and how many activity lines it had after. */
export const undoItem = v.object({ issueId: v.id('issues'), before: fields, after: fields, seen: v.number() });
export type UndoItem = typeof undoItem.type;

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
    // The most runs the person agreed to start (RunConfirm). Issues filed elsewhere since would start more.
    runs: v.optional(v.number()),
  },
  returns: v.object({
    updated: v.number(),
    skipped: v.array(skip),
    undo: v.array(undoItem),
  }),
  handler: async (ctx, { workspaceId, ...args }) => await updateManyFor(ctx, await requireMember(ctx, workspaceId), args),
});

export type BulkUpdate = Pick<UpdateIssueArgs, 'status' | 'priority' | 'assigneeId' | 'dueDate' | 'sessionId'> & {
  issueIds: Id<'issues'>[];
  addLabels?: string[];
  removeLabels?: string[];
  runs?: number;
};

/* The bulk bar's changes, for the browser and for agents over the API (KOB-148), each issue as `me` would change it
   alone. */
export async function updateManyFor(ctx: MutationCtx, me: Doc<'members'>, { issueIds, addLabels, removeLabels, runs, ...set }: BulkUpdate) {
  if (Object.values(set).every((x) => x === undefined) && !addLabels?.length && !removeLabels?.length)
    fail('bad_request', 'Choose what to change');
  const off = new Set((removeLabels ?? []).map((l) => l.trim().toLowerCase()));
  const told: Told = { assigned: [], done: [] };
  const skipped: Skip[] = [];
  const undo: UndoItem[] = [];
  // Parents go last, so closing a parent together with its sub-issues is not refused for them (KOB-127).
  const ids = idsOf(issueIds);
  const parents = new Set<Id<'issues'>>();
  for (const id of ids) if ((await ctx.db.get('issues', id))?.children) parents.add(id);
  for (const issueId of [...ids.filter((id) => !parents.has(id)), ...parents]) {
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
    if (FIELDS.some((f) => !same(before[f], after[f]))) undo.push({ issueId, before, after, seen: 0 });
  }
  if (runs !== undefined && runsToStart(me, told) > runs)
    fail('conflict', 'Some of these issues are in other folders now, so this would start more runs. Look again.');
  await tellAll(ctx, me, told);
  // Read once everything this change does is done: an assignment's run can write on an issue's activity too.
  for (const item of undo) item.seen = (await ctx.db.get('issues', item.issueId))!.revision ?? 0;
  return { updated: undo.length, skipped, undo };
}

/** Puts back what a bulk change set, issue by issue, through the same updateIssue, so it can do no more than changing
 *  the issue would. An issue anything has happened on since is kept as it is, and counted. */
export const undo = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    items: v.array(undoItem),
  },
  returns: v.object({ restored: v.number(), kept: v.number(), skipped: v.array(skip) }),
  handler: async (ctx, { workspaceId, items }) => await undoManyFor(ctx, await requireMember(ctx, workspaceId), items),
});

export async function undoManyFor(ctx: MutationCtx, me: Doc<'members'>, items: UndoItem[]) {
  if (items.length > BULK_MAX) fail('bad_request', `Undo at most ${BULK_MAX} issues at once, not ${items.length}`);
  const told: Told = { assigned: [], done: [] };
  const skipped: Skip[] = [];
  let restored = 0;
  let kept = 0;
  const ac = access(ctx, me);
  for (const { issueId, before, after, seen } of items) {
    const issue = await ctx.db.get('issues', issueId);
    // Nothing about an issue is read before the person is known to be able to change it, and a missing issue is
    // refused in the same words, so Undo says nothing about one they cannot see.
    if (!issue || issue.workspaceId !== me.workspaceId || !(await ac.can(issue, 'issues', 'edit'))) {
      skipped.push({ issueId, reason: 'you can’t edit it' });
      continue;
    }
    const changed = FIELDS.filter((f) => !same(before[f], after[f]));
    // A field changed away and back again looks untouched, so any later activity on the issue keeps all of it.
    if ((issue.revision ?? 0) !== seen || changed.some((f) => !same(fieldsOf(issue)[f], after[f]))) {
      kept += changed.length;
      continue;
    }
    const back: UpdateIssueArgs = Object.fromEntries(changed.map((f) => [f, before[f]]));
    if (!Object.keys(back).length) continue;
    try {
      await updateIssue(ctx, me, issueId, back, false, told);
      restored++;
    } catch (e) {
      skipped.push({ issueId, reason: reason(e) });
    }
  }
  // Undo starts no run: nobody was asked about one (an agent given its issues back hears in its inbox).
  await tellAll(ctx, me, told, false);
  return { restored, kept, skipped };
}

/** The most members, people and agents together, whose access a move compares. A workspace bigger than this moves
 *  issues across projects only through an owner or admin. Each one's access is worked out for both places, which is
 *  most of a move's time: at 2000 a move took close to a minute on a test machine, beyond what a request may take. */
const VIEWERS_READ = 500;

/** Who can see issues filed at a place, for each place one move compares, from one read of the members: by their
 *  lasting access, with no run counted, since a run narrows an agent only while it lasts and a moved issue stays
 *  moved. A place resolves to null when there are more members than a move compares, or folders than can be read. */
function audiences(ctx: QueryCtx, workspaceId: Id<'workspaces'>) {
  let everyone: Promise<Doc<'members'>[] | null> | undefined;
  const perms = new Map<string, Promise<Perms>>();
  const places = new Map<string, Promise<Set<Id<'members'>> | null>>();
  const members = () =>
    (everyone ??= (async () => {
      const out: Doc<'members'>[] = [];
      for (const kind of ['human', 'agent'] as const)
        out.push(...(await currentMembers(ctx, workspaceId, kind).take(VIEWERS_READ + 1 - out.length)));
      return out.length > VIEWERS_READ ? null : out;
    })());
  const at = async (projectId: Id<'projects'>, folderId: Id<'folders'> | undefined) => {
    const all = await members();
    const folders = await foldersOf(ctx, workspaceId);
    if (!all || folders.truncated) return null;
    const out = new Set<Id<'members'>>();
    for (const m of all) {
      const key = `${m._id}/${projectId}`;
      if (!perms.has(key)) perms.set(key, lastingPerms(ctx, m, projectId));
      if (atLeast((await perms.get(key)!).issues, 'view') && (await lets(ctx, folders, folderId, m))) out.add(m._id);
    }
    return out;
  };
  return (projectId: Id<'projects'>, folderId: Id<'folders'> | undefined) => {
    const key = `${projectId}/${folderId ?? ''}`;
    if (!places.has(key)) places.set(key, at(projectId, folderId));
    return places.get(key)!;
  };
}

const WIDER = 'More people would see it there, which only an owner or admin can allow. Ask an admin.';

/** The most GitHub links one move takes with its issues. At 5000, 500 issues took longer than a request may. */
const LINKS_MOVED = 1000;

/** The issue, if `me` may move it to `folderId` in `project`; otherwise the reason it stays, as a refusal. */
async function movable(
  ctx: MutationCtx,
  me: Doc<'members'>,
  issueId: Id<'issues'>,
  project: Doc<'projects'>,
  folderId: Id<'folders'> | undefined,
  audience: ReturnType<typeof audiences>,
) {
  const issue = await ctx.db.get('issues', issueId);
  if (!issue || issue.workspaceId !== me.workspaceId) fail('not_found', 'No such issue');
  await assertCanAt(ctx, me, issue, 'issues', 'edit', 'issue');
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
    const here = await audience(issue.projectId, issue.folderId);
    const wanted = await audience(project._id, folderId);
    // Its own code: the person may edit it, so the reason can be said in full.
    if (!here || !wanted || [...wanted].some((m) => !here.has(m))) fail('wider', WIDER);
  }
  return issue;
}

/** Moves one issue to `folderId` in `project`, once `movable` has said it may go. It takes the project's next
 *  number, and its old key keeps finding it (lib/issueKeys.ts). Its activity, description history and files go with
 *  it, and so do its GitHub links where that project is connected to their repository. An assignee who cannot see it
 *  there is taken off. */
async function moveIssue(
  ctx: MutationCtx,
  me: Doc<'members'>,
  issue: Doc<'issues'>,
  projectId: Id<'projects'>,
  folderId: Id<'folders'> | undefined,
  repos: Doc<'githubRepos'>[],
) {
  const project = (await ctx.db.get('projects', projectId))!;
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
    key: `${from.key.toUpperCase()}-${issue.number}`,
  });
  // Sub-issues belong to their parent's project, so a move to another one takes it out of its family.
  await leaveFamily(ctx, issue, me._id, `moved to ${project.name}`);
  const key = `${project.key}-${number}`;
  await ctx.db.patch('issues', issue._id, {
    projectId: project._id,
    number,
    folderId,
    rank: await nextRank(ctx, project._id, issue.status),
    assigneeId,
  });
  // A pull request's link goes with it where the new project is connected to that repository (`repos`), so its
  // releases count the issue. Elsewhere the link stays with the connection that made it, which keeps it up to date
  // (github.ts). `move` has counted them.
  for (const repoId of new Set(repos.map((r) => r.repoId)))
    for await (const link of ctx.db
      .query('githubLinks')
      .withIndex('by_issueId_and_repoId', (q) => q.eq('issueId', issue._id).eq('repoId', repoId)))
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
    return await moveManyFor(ctx, await requireMember(ctx, project.workspaceId), { issueIds, project, folderId });
  },
});

export async function moveManyFor(ctx: MutationCtx, me: Doc<'members'>, { issueIds, project, folderId }: { issueIds: Id<'issues'>[]; project: Doc<'projects'>; folderId?: Id<'folders'> }) {
  const projectId = project._id;
  if (project.status === 'archived')
    fail('bad_request', `${project.name} is archived. Restore it to move issues into it.`);
  if (folderId) await visibleFolder(access(ctx, me), folderId, project._id);
  await assertCanAt(ctx, me, { projectId, folderId }, 'issues', 'edit');
  const ids = idsOf(issueIds);
  if (ids.length > MOVE_MAX) fail('bad_request', `Move at most ${MOVE_MAX} issues at once, not ${ids.length}`);
  const audience = audiences(ctx, me.workspaceId);
  const repos = await ctx.db
    .query('githubRepos')
    .withIndex('by_projectId', (q) => q.eq('projectId', projectId))
    .take(100);
  // What may go is decided first, so an issue that stays (held by the Work queue, say) counts for nothing below.
  const going: Doc<'issues'>[] = [];
  const skipped: Skip[] = [];
  for (const issueId of ids) {
    try {
      going.push(await movable(ctx, me, issueId, project, folderId, audience));
    } catch (e) {
      skipped.push({ issueId, reason: reason(e) });
    }
  }
  // Each link that goes with its issue is written, so a move takes at most so many, counted before anything moves.
  // Only links to a repository the project is connected to go; the rest stay and count for nothing.
  let links = 0;
  for (const issue of going)
    for (const repoId of new Set(repos.map((r) => r.repoId))) {
      const rows = await ctx.db
        .query('githubLinks')
        .withIndex('by_issueId_and_repoId', (q) => q.eq('issueId', issue._id).eq('repoId', repoId))
        .take(LINKS_MOVED + 1 - links);
      links += rows.length;
      if (links > LINKS_MOVED)
        fail('bad_request', `These issues have more than ${LINKS_MOVED} GitHub links between them. Move fewer at once.`);
    }
  const moved: { issueId: Id<'issues'>; key: string }[] = [];
  for (const issue of going) {
    try {
      moved.push({ issueId: issue._id, key: await moveIssue(ctx, me, issue, projectId, folderId, repos) });
    } catch (e) {
      skipped.push({ issueId: issue._id, reason: reason(e) });
    }
  }
  return { moved, skipped };
}
