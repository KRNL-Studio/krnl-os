import { v } from 'convex/values';
import { paginationOptsValidator, paginationResultValidator } from 'convex/server';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import schema, { issueStatus } from './schema';
import { access, assertCanAt, atLeast, fail, isAdmin, memberOf, requireMember } from './lib/access';
import { visibleFolder } from './folders';
import { mentionIds, plain } from './lib/mentions';
import { notify } from './lib/notify';
import { onAgentAddressed } from './lib/agentHooks';

export const STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'] as const;
type Status = (typeof STATUSES)[number];
const STATUS_LABEL: Record<Status, string> = {
  backlog: 'Backlog',
  todo: 'Todo',
  in_progress: 'In progress',
  in_review: 'In review',
  done: 'Done',
  canceled: 'Canceled',
};
const PRIORITY_LABEL = ['No priority', 'Urgent', 'High', 'Medium', 'Low'];

const person = v.object({
  _id: v.id('members'),
  name: v.string(),
  kind: v.union(v.literal('human'), v.literal('agent')),
  avatarUrl: v.optional(v.string()),
});

async function personOf(ctx: QueryCtx, id: Id<'members'> | undefined) {
  if (!id) return undefined;
  const m = await ctx.db.get('members', id);
  if (!m) return undefined;
  const u = m.userId ? await ctx.db.get('users', m.userId) : null;
  return { _id: m._id, name: m.name, kind: m.kind, avatarUrl: u?.avatarUrl };
}

const row = v.object({ issue: schema.doc('issues'), assignee: v.optional(person), key: v.string() });

async function readableProject(ctx: QueryCtx, projectId: Id<'projects'>) {
  const project = await ctx.db.get('projects', projectId);
  if (!project) return null;
  const me = await memberOf(ctx, project.workspaceId);
  if (!me) return null;
  const ac = access(ctx, me);
  const perms = await ac.perms(projectId);
  return atLeast(perms.issues, 'view') ? { project, me, perms, ac } : null;
}

/**
 * Walks an index in order and keeps the rows `keep` accepts, up to `limit`. Rows that are refused
 * (closed, or in a folder this member cannot open) do not count towards the limit, so they cannot
 * push visible rows out. `truncated` says whether more visible rows came after the last one kept.
 */
async function collectVisible<T>(rows: AsyncIterable<T>, limit: number, keep: (row: T) => Promise<boolean>) {
  const out: T[] = [];
  for await (const row of rows) {
    if (!(await keep(row))) continue;
    if (out.length === limit) return { rows: out, truncated: true };
    out.push(row);
  }
  return { rows: out, truncated: false };
}

const CLOSED: readonly Status[] = ['done', 'canceled'];

/** Every issue in a project that I can see, by status and rank. */
export const list = query({
  args: { projectId: v.id('projects') },
  returns: v.union(
    v.null(),
    v.object({ rows: v.array(row), canEdit: v.boolean(), canComment: v.boolean(), truncated: v.boolean() }),
  ),
  handler: async (ctx, { projectId }) => {
    const r = await readableProject(ctx, projectId);
    if (!r) return null;
    const rows = [];
    let truncated = false;
    const people = new Map<string, Awaited<ReturnType<typeof personOf>>>();
    for (const status of STATUSES) {
      const found = await collectVisible(
        ctx.db.query('issues').withIndex('by_projectId_and_status_and_rank', (q) => q.eq('projectId', projectId).eq('status', status)),
        CLOSED.includes(status) ? 200 : 1000,
        (issue) => r.ac.open(issue.folderId),
      );
      truncated ||= found.truncated;
      for (const issue of found.rows) {
        const a = issue.assigneeId;
        if (a && !people.has(a)) people.set(a, await personOf(ctx, a));
        rows.push({ issue, assignee: a ? people.get(a) : undefined, key: `${r.project.key}-${issue.number}` });
      }
    }
    return { rows, canEdit: atLeast(r.perms.issues, 'edit'), canComment: atLeast(r.perms.issues, 'comment'), truncated };
  },
});

/** Open issues assigned to me, across every project I can see (500 at most). */
export const mine = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.array(v.object({ issue: schema.doc('issues'), key: v.string(), project: v.object({ _id: v.id('projects'), name: v.string(), color: v.string() }) })),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    const ac = access(ctx, me);
    const projects = new Map<string, Doc<'projects'> | null>();
    const found = await collectVisible(
      ctx.db.query('issues').withIndex('by_workspaceId_and_assigneeId', (q) => q.eq('workspaceId', workspaceId).eq('assigneeId', me._id)),
      500,
      async (issue) => {
        if (CLOSED.includes(issue.status)) return false;
        if (!projects.has(issue.projectId)) projects.set(issue.projectId, await ctx.db.get('projects', issue.projectId));
        return !!projects.get(issue.projectId) && (await ac.can(issue, 'issues', 'view'));
      },
    );
    return found.rows.map((issue) => {
      const p = projects.get(issue.projectId)!;
      return { issue, key: `${p.key}-${issue.number}`, project: { _id: p._id, name: p.name, color: p.color } };
    });
  },
});

export const get = query({
  args: { issueId: v.id('issues') },
  returns: v.union(
    v.null(),
    v.object({
      issue: schema.doc('issues'),
      key: v.string(),
      assignee: v.optional(person),
      creator: v.optional(person),
      canEdit: v.boolean(),
      canComment: v.boolean(),
    }),
  ),
  handler: async (ctx, { issueId }) => {
    const issue = await ctx.db.get('issues', issueId);
    if (!issue) return null;
    const r = await readableProject(ctx, issue.projectId);
    if (!r || !(await r.ac.open(issue.folderId))) return null;
    return {
      issue,
      key: `${r.project.key}-${issue.number}`,
      assignee: await personOf(ctx, issue.assigneeId),
      creator: await personOf(ctx, issue.creatorId),
      canEdit: atLeast(r.perms.issues, 'edit'),
      canComment: atLeast(r.perms.issues, 'comment'),
    };
  },
});

const activityItem = v.object({ entry: schema.doc('issueActivity'), author: v.optional(person), names: v.record(v.string(), v.string()) });

/** Activity by author and by mention, each read once per request however many entries they appear in. */
function lookups(ctx: QueryCtx) {
  const people = new Map<string, ReturnType<typeof personOf>>();
  const names = new Map<string, Promise<string | null>>();
  return {
    person(id: Id<'members'>) {
      if (!people.has(id)) people.set(id, personOf(ctx, id));
      return people.get(id)!;
    },
    name(id: string) {
      if (!names.has(id)) {
        const mid = ctx.db.normalizeId('members', id);
        names.set(id, mid ? ctx.db.get('members', mid).then((m) => m?.name ?? null) : Promise.resolve(null));
      }
      return names.get(id)!;
    },
  };
}

/** An issue's activity, newest first, a page at a time. The first page is what is current. */
export const activity = query({
  args: { issueId: v.id('issues'), paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(activityItem),
  handler: async (ctx, { issueId, paginationOpts }) => {
    const issue = await ctx.db.get('issues', issueId);
    const r = issue ? await readableProject(ctx, issue.projectId) : null;
    if (!issue || !r || !(await r.ac.open(issue.folderId))) return { page: [], isDone: true, continueCursor: '' };
    const res = await ctx.db
      .query('issueActivity')
      .withIndex('by_issueId', (q) => q.eq('issueId', issueId))
      .order('desc')
      .paginate(paginationOpts);
    const cache = lookups(ctx);
    const page = [];
    for (const entry of res.page) {
      const names: Record<string, string> = {};
      for (const id of mentionIds(entry.body)) {
        const name = await cache.name(id);
        if (name) names[id] = name;
      }
      page.push({ entry, author: await cache.person(entry.authorId), names });
    }
    return { ...res, page };
  },
});

async function nextRank(ctx: QueryCtx, projectId: Id<'projects'>, status: Status) {
  const last = await ctx.db
    .query('issues')
    .withIndex('by_projectId_and_status_and_rank', (q) => q.eq('projectId', projectId).eq('status', status))
    .order('desc')
    .first();
  return (last?.rank ?? 0) + 1024;
}

async function validAssignee(ctx: QueryCtx, workspaceId: Id<'workspaces'>, id: Id<'members'> | undefined) {
  if (!id) return undefined;
  const m = await ctx.db.get('members', id);
  if (!m || m.workspaceId !== workspaceId || m.removed) fail('bad_request', 'That person is not in this workspace');
  return m;
}

async function tellAssignee(ctx: MutationCtx, me: Doc<'members'>, issue: Doc<'issues'>, key: string, assignee: Doc<'members'>) {
  await notify(ctx, assignee._id, {
    workspaceId: issue.workspaceId,
    kind: 'assigned',
    actorId: me._id,
    title: `${key} ${issue.title}`,
    preview: `${me.name} assigned this to ${assignee._id === me._id ? 'themselves' : 'you'}`,
    issueId: issue._id,
  });
  if (assignee.kind === 'agent' && assignee._id !== me._id) await onAgentAddressed(ctx, { agent: assignee, by: me, issueId: issue._id });
}

export type CreateIssueArgs = {
  projectId: Id<'projects'>;
  folderId?: Id<'folders'>;
  title: string;
  description?: string;
  status?: Status;
  priority?: number;
  assigneeId?: Id<'members'>;
  dueDate?: string;
  labels?: string[];
};

/** Create as a member — used by the browser and by agents over the API. */
export async function createIssue(ctx: MutationCtx, me: Doc<'members'>, a: CreateIssueArgs) {
  const project = await ctx.db.get('projects', a.projectId);
  if (!project || project.workspaceId !== me.workspaceId) fail('not_found', 'No such project');
  if (a.folderId) await visibleFolder(access(ctx, me), a.folderId, project._id);
  await assertCanAt(ctx, me, { projectId: project._id, folderId: a.folderId }, 'issues', 'edit');
  const title = a.title.trim().slice(0, 300);
  if (!title) fail('bad_request', 'Give the issue a title');
  const assignee = await validAssignee(ctx, me.workspaceId, a.assigneeId);
  const status = a.status ?? 'todo';
  const number = project.nextIssueNumber;
  await ctx.db.patch('projects', project._id, { nextIssueNumber: number + 1 });
  const id = await ctx.db.insert('issues', {
    workspaceId: me.workspaceId,
    projectId: project._id,
    folderId: a.folderId,
    number,
    title,
    description: a.description?.slice(0, 50000),
    status,
    priority: clampPriority(a.priority ?? 0),
    assigneeId: assignee?._id,
    creatorId: me._id,
    dueDate: validDate(a.dueDate),
    labels: cleanLabels(a.labels ?? []),
    rank: await nextRank(ctx, project._id, status),
    completedAt: status === 'done' ? Date.now() : undefined,
  });
  const issue = (await ctx.db.get('issues', id))!;
  if (assignee) await tellAssignee(ctx, me, issue, `${project.key}-${number}`, assignee);
  return { id, key: `${project.key}-${number}` };
}

export const create = mutation({
  args: {
    projectId: v.id('projects'),
    folderId: v.optional(v.id('folders')),
    title: v.string(),
    description: v.optional(v.string()),
    status: v.optional(issueStatus),
    priority: v.optional(v.number()),
    assigneeId: v.optional(v.id('members')),
    dueDate: v.optional(v.string()),
    labels: v.optional(v.array(v.string())),
  },
  returns: v.object({ id: v.id('issues'), key: v.string() }),
  handler: async (ctx, a) => {
    const project = await ctx.db.get('projects', a.projectId);
    if (!project) fail('not_found', 'No such project');
    const me = await requireMember(ctx, project.workspaceId);
    return await createIssue(ctx, me, a);
  },
});

/** 0 (none) to 4 (low). NaN and infinities have no place in that range, so they are refused, not clamped. */
function clampPriority(p: number) {
  if (!Number.isFinite(p)) fail('bad_request', 'Priority must be a number from 0 to 4');
  return Math.max(0, Math.min(4, Math.round(p)));
}
function validDate(d: string | undefined) {
  if (!d) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) fail('bad_request', 'Dates are YYYY-MM-DD');
  return d;
}
function cleanLabels(labels: string[]) {
  return [...new Set(labels.map((l) => l.trim().toLowerCase().slice(0, 30)).filter(Boolean))].slice(0, 10);
}

export type UpdateIssueArgs = {
  title?: string;
  description?: string;
  status?: Status;
  priority?: number;
  assigneeId?: Id<'members'> | null;
  dueDate?: string | null;
  labels?: string[];
};

/** Change an issue as a member. Each visible change is written to the activity. */
export async function updateIssue(ctx: MutationCtx, me: Doc<'members'>, issueId: Id<'issues'>, a: UpdateIssueArgs) {
  const issue = await ctx.db.get('issues', issueId);
  if (!issue || issue.workspaceId !== me.workspaceId) fail('not_found', 'No such issue');
  await assertCanAt(ctx, me, issue, 'issues', 'edit', 'issue');
  const project = (await ctx.db.get('projects', issue.projectId))!;
  const patch: Partial<Doc<'issues'>> = {};
  const changes: string[] = [];

  if (a.title !== undefined) {
    const t = a.title.trim().slice(0, 300);
    if (!t) fail('bad_request', 'An issue needs a title');
    if (t !== issue.title) {
      patch.title = t;
      changes.push(`renamed it to “${t}”`);
    }
  }
  if (a.description !== undefined && a.description !== issue.description) patch.description = a.description.slice(0, 50000);
  if (a.status !== undefined && a.status !== issue.status) {
    patch.status = a.status;
    patch.rank = await nextRank(ctx, issue.projectId, a.status);
    patch.completedAt = a.status === 'done' ? Date.now() : undefined;
    changes.push(`moved it from ${STATUS_LABEL[issue.status]} to ${STATUS_LABEL[a.status]}`);
  }
  if (a.priority !== undefined && clampPriority(a.priority) !== issue.priority) {
    patch.priority = clampPriority(a.priority);
    changes.push(`set priority to ${PRIORITY_LABEL[patch.priority]}`);
  }
  let newAssignee: Doc<'members'> | undefined;
  if (a.assigneeId !== undefined && (a.assigneeId ?? undefined) !== issue.assigneeId) {
    newAssignee = await validAssignee(ctx, issue.workspaceId, a.assigneeId ?? undefined);
    patch.assigneeId = newAssignee?._id;
    changes.push(newAssignee ? `assigned it to ${newAssignee.name}` : 'unassigned it');
  }
  if (a.dueDate !== undefined && (a.dueDate ?? undefined) !== issue.dueDate) {
    patch.dueDate = validDate(a.dueDate ?? undefined);
    changes.push(patch.dueDate ? `set the due date to ${patch.dueDate}` : 'removed the due date');
  }
  if (a.labels !== undefined) {
    const next = cleanLabels(a.labels);
    if (next.join() !== issue.labels.join()) {
      patch.labels = next;
      changes.push(next.length ? `set labels to ${next.join(', ')}` : 'removed the labels');
    }
  }
  if (!Object.keys(patch).length) return;
  await ctx.db.patch('issues', issueId, patch);
  for (const c of changes) await ctx.db.insert('issueActivity', { issueId, authorId: me._id, kind: 'change', body: c });

  const updated = (await ctx.db.get('issues', issueId))!;
  const key = `${project.key}-${issue.number}`;
  if (newAssignee) await tellAssignee(ctx, me, updated, key, newAssignee);
  // Whoever filed it hears when it is finished.
  if (patch.status === 'done' && issue.creatorId !== me._id) {
    await notify(ctx, issue.creatorId, {
      workspaceId: issue.workspaceId,
      kind: 'comment',
      actorId: me._id,
      title: `${key} ${updated.title}`,
      preview: `${me.name} marked it done`,
      issueId,
    });
  }
}

export const update = mutation({
  args: {
    issueId: v.id('issues'),
    title: v.optional(v.string()),
    description: v.optional(v.string()),
    status: v.optional(issueStatus),
    priority: v.optional(v.number()),
    assigneeId: v.optional(v.union(v.id('members'), v.null())),
    dueDate: v.optional(v.union(v.string(), v.null())),
    labels: v.optional(v.array(v.string())),
  },
  returns: v.null(),
  handler: async (ctx, { issueId, ...a }) => {
    const issue = await ctx.db.get('issues', issueId);
    if (!issue) fail('not_found', 'No such issue');
    const me = await requireMember(ctx, issue.workspaceId);
    await updateIssue(ctx, me, issueId, a);
    return null;
  },
});

const COLUMN_MAX = 5000;

/** A card a drop is placed beside must still be in the column dropped into. Someone may have moved it meanwhile. */
async function beside(ctx: QueryCtx, issue: Doc<'issues'>, id: Id<'issues'>, status: Status) {
  if (id === issue._id) fail('bad_request', 'A card cannot be placed beside itself');
  const card = await ctx.db.get('issues', id);
  if (!card || card.projectId !== issue.projectId || card.status !== status)
    fail('conflict', 'That card has moved. Refresh the board and try again');
  return card;
}

/** Renumbers a column, in its order with `issue` put just below `above`, so there is room again between cards. */
async function reorder(ctx: MutationCtx, issue: Doc<'issues'>, status: Status, above: Doc<'issues'>) {
  const order = (
    await ctx.db
      .query('issues')
      .withIndex('by_projectId_and_status_and_rank', (q) => q.eq('projectId', issue.projectId).eq('status', status))
      .take(COLUMN_MAX)
  ).filter((c) => c._id !== issue._id);
  order.splice(order.findIndex((c) => c._id === above._id) + 1, 0, issue);
  for (const [i, c] of order.entries()) {
    const rank = (i + 1) * 1024;
    if (c.rank !== rank || c._id === issue._id) await ctx.db.patch('issues', c._id, { rank });
  }
}

/** Drag on the board: into a column, between two cards. */
export const move = mutation({
  args: {
    issueId: v.id('issues'),
    status: issueStatus,
    before: v.optional(v.id('issues')), // the card that ends up just above
    after: v.optional(v.id('issues')), // the card that ends up just below
  },
  returns: v.null(),
  handler: async (ctx, { issueId, status, before, after }) => {
    const issue = await ctx.db.get('issues', issueId);
    if (!issue) fail('not_found', 'No such issue');
    const me = await requireMember(ctx, issue.workspaceId);
    await assertCanAt(ctx, me, issue, 'issues', 'edit', 'issue');
    const above = before ? await beside(ctx, issue, before, status) : null;
    const below = after ? await beside(ctx, issue, after, status) : null;
    if (status !== issue.status) await updateIssue(ctx, me, issueId, { status });
    if (above && below) {
      const rank = (above.rank + below.rank) / 2;
      // Halving runs out of floating-point room after about 40 drops into one gap. Then the column is renumbered.
      if (above.rank < rank && rank < below.rank) await ctx.db.patch('issues', issueId, { rank });
      else await reorder(ctx, issue, status, above);
    } else if (above) await ctx.db.patch('issues', issueId, { rank: above.rank + 1024 });
    else if (below) await ctx.db.patch('issues', issueId, { rank: below.rank - 1024 });
    return null;
  },
});

export async function commentOn(ctx: MutationCtx, me: Doc<'members'>, issueId: Id<'issues'>, body: string) {
  const issue = await ctx.db.get('issues', issueId);
  if (!issue || issue.workspaceId !== me.workspaceId) fail('not_found', 'No such issue');
  await assertCanAt(ctx, me, issue, 'issues', 'comment', 'issue');
  const text = body.trim().slice(0, 20000);
  if (!text) fail('bad_request', 'Write something first');
  await ctx.db.insert('issueActivity', { issueId, authorId: me._id, kind: 'comment', body: text });
  const project = (await ctx.db.get('projects', issue.projectId))!;
  const key = `${project.key}-${issue.number}`;
  const names = new Map<string, string>();
  const mentioned: Doc<'members'>[] = [];
  for (const raw of mentionIds(text)) {
    const id = ctx.db.normalizeId('members', raw);
    const m = id ? await ctx.db.get('members', id) : null;
    if (m && m.workspaceId === issue.workspaceId) {
      names.set(m._id, m.name);
      mentioned.push(m);
    }
  }
  const preview = plain(text, names);
  const told = new Set<string>();
  for (const m of mentioned) {
    told.add(m._id);
    await notify(ctx, m._id, { workspaceId: issue.workspaceId, kind: 'mention', actorId: me._id, title: `${key} ${issue.title}`, preview, issueId });
    if (m.kind === 'agent') await onAgentAddressed(ctx, { agent: m, by: me, issueId, comment: text });
  }
  for (const to of [issue.assigneeId, issue.creatorId]) {
    if (!to || told.has(to)) continue;
    told.add(to);
    await notify(ctx, to, { workspaceId: issue.workspaceId, kind: 'comment', actorId: me._id, title: `${key} ${issue.title}`, preview, issueId });
  }
}

export const comment = mutation({
  args: { issueId: v.id('issues'), body: v.string() },
  returns: v.null(),
  handler: async (ctx, { issueId, body }) => {
    const issue = await ctx.db.get('issues', issueId);
    if (!issue) fail('not_found', 'No such issue');
    const me = await requireMember(ctx, issue.workspaceId);
    await commentOn(ctx, me, issueId, body);
    return null;
  },
});

export const remove = mutation({
  args: { issueId: v.id('issues') },
  returns: v.null(),
  handler: async (ctx, { issueId }) => {
    const issue = await ctx.db.get('issues', issueId);
    if (!issue) fail('not_found', 'No such issue');
    const me = await requireMember(ctx, issue.workspaceId);
    // Deleting is editing: the issue's current project access and folder decide it, before the creator/admin rule.
    await assertCanAt(ctx, me, issue, 'issues', 'edit', 'issue');
    if (issue.creatorId !== me._id && !isAdmin(me)) fail('forbidden', 'Only whoever filed it, or an admin, can delete an issue');
    // All of it goes, in batches, so no comment or change is left pointing at a deleted issue.
    for (;;) {
      const batch = await ctx.db.query('issueActivity').withIndex('by_issueId', (q) => q.eq('issueId', issueId)).take(500);
      if (!batch.length) break;
      for (const a of batch) await ctx.db.delete('issueActivity', a._id);
    }
    await ctx.db.delete('issues', issueId);
    return null;
  },
});
