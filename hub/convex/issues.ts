import { v } from 'convex/values';
import { paginationOptsValidator, paginationResultValidator } from 'convex/server';
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { sessionFor } from './lib/sessionRoute';
import type { Doc, Id } from './_generated/dataModel';
import schema, { issueStatus } from './schema';
import { access, assertCanAt, atLeast, currentMembers, fail, memberOf, requireMember, type Access } from './lib/access';
import { directoryOf } from './lib/directory';
import { visibleFolder } from './folders';
import { mentionIds, plain } from './lib/mentions';
import { notify } from './lib/notify';
import { onAgentAddressed, onAgentGivenIssues } from './lib/agentHooks';
import { takeVisible } from './lib/scan';
import { addActivity, touchIssue } from './lib/issueActivity';
import { cleanFilter, matchesFilter } from '../shared/issueView';
import { openQueueJob } from './lib/workQueueState';
import { assertMayMoveClaimed, claimHolder, claimLapsesAt } from './lib/claims';
import { assertNoBlockingFindings, reviewRulesOf } from './reviews';
import { assertMayClose, assertParent, CHILDREN_MAX, childrenOf, isClosed, keyOf, recountChildren, projectIssueFamily, visibleParent, visibleFamilyActivity } from './lib/subIssues';
import { checklistOf, itemKey, plainItem } from '../shared/checklist';
import { likeness, LIKELY, wordsOf } from './lib/duplicates';

export const STATUSES = ['triage', 'backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'] as const;
type Status = (typeof STATUSES)[number];
const STATUS_LABEL: Record<Status, string> = {
  triage: 'Triage',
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
 * (closed, in a folder this member cannot open, or not matching the filter) do not count towards
 * the limit, so they cannot push visible rows out. `truncated` says whether more visible rows came
 * after the last one kept. With `countTo`, it reads on past the limit to count the visible rows, up
 * to that many (`capped`). `budget` bounds the rows read, so a filter that few rows pass cannot
 * walk a whole table; running out of it counts as truncated and capped.
 */
async function collectVisible<T>(rows: AsyncIterable<T>, limit: number, keep: (row: T) => Promise<boolean>, countTo?: number, budget = Infinity) {
  const out: T[] = [];
  let total = 0;
  let read = 0;
  for await (const row of rows) {
    if (read++ >= budget) return { rows: out, truncated: true, total, capped: !!countTo };
    if (!(await keep(row))) continue;
    total++;
    if (out.length < limit) out.push(row);
    else if (!countTo || total > countTo) return { rows: out, truncated: true, total: total - 1, capped: !!countTo };
  }
  return { rows: out, truncated: total > out.length, total, capped: false };
}

const CLOSED: readonly Status[] = ['done', 'canceled'];
/** Closed issues shown per column until the reader asks for more. */
export const CLOSED_PAGE = 200;
/** Closed issues counted per column; past this the count says "at least". */
const CLOSED_COUNT_MAX = 5000;
const OPEN_MAX = 1000;
/** Rows read per status before a listing stops looking, however few of them pass the filter. */
const READ_MAX = 5000;
/** Labels offered to filter by. */
const LABEL_CHOICES = 100;
const column = v.object({ shown: v.number(), total: v.number(), capped: v.optional(v.boolean()) });
const listFilter = v.object({
  labels: v.optional(v.array(v.string())),
  priorities: v.optional(v.array(v.number())),
  statuses: v.optional(v.array(issueStatus)),
});

/**
 * Every issue in a project that I can see, by status and rank. Done and Canceled can grow without
 * end, so they show the most recently closed first, `closedLimit` of them, with how many there are.
 *
 * `filter` narrows what is read: the limits and counts are of the issues that pass it, so "label seo,
 * done" finds the latest done issues labelled seo, not the seo ones among the latest done. An empty
 * part lets everything through; within a part any value will do. `labels` lists the labels in use
 * on the statuses read, with or without the filter, so choosing one does not hide the others.
 */
export const list = query({
  args: { projectId: v.id('projects'), closedLimit: v.optional(v.number()), filter: v.optional(listFilter) },
  returns: v.union(
    v.null(),
    v.object({
      rows: v.array(row),
      canEdit: v.boolean(),
      canComment: v.boolean(),
      truncated: v.boolean(),
      columns: v.object({ done: column, canceled: column }),
      labels: v.array(v.object({ label: v.string(), count: v.number() })),
      /** How many review rounds the project allows, for "Review round 2 of 2" on each row (KOB-125). */
      reviewRounds: v.number(),
      /** How many issues wait in Triage, which is left out unless the filter asks for it by name (KOB-126). */
      triage: v.number(),
    }),
  ),
  handler: async (ctx, { projectId, closedLimit, filter: asked }) => {
    const r = await readableProject(ctx, projectId);
    if (!r) return null;
    const filter = cleanFilter(asked);
    const closedShown = Math.max(1, Math.min(CLOSED_COUNT_MAX, Math.floor(closedLimit ?? CLOSED_PAGE)));
    const inUse = new Map<string, number>();
    const rows = [];
    let truncated = false;
    const columns = { done: { shown: 0, total: 0 }, canceled: { shown: 0, total: 0 } } as Record<
      'done' | 'canceled',
      { shown: number; total: number; capped?: boolean }
    >;
    const people = new Map<string, Awaited<ReturnType<typeof personOf>>>();
    // The findings an agent filed under one parent wait inside it: the parent stands for them until it is triaged.
    const triageParents = new Map<Id<'issues'>, boolean>();
    const insideTriage = async (issue: Doc<'issues'>) => {
      if (!issue.parentId) return false;
      if (!triageParents.has(issue.parentId))
        triageParents.set(issue.parentId, (await visibleParent(ctx, r.ac, issue))?.status === 'triage');
      return triageParents.get(issue.parentId)!;
    };
    let triage = 0;
    for (const status of STATUSES) {
      const index = ctx.db
        .query('issues')
        .withIndex('by_projectId_and_status_and_rank', (q) => q.eq('projectId', projectId).eq('status', status));
      // Triage is shown only when asked for by name. Otherwise the page says how many wait there.
      if (status === 'triage' && !filter.statuses.includes('triage')) {
        const waiting = await collectVisible(index, 0, async (issue) => (await r.ac.open(issue.folderId)) && !(await insideTriage(issue)), OPEN_MAX, READ_MAX);
        triage = waiting.total;
        continue;
      }
      if (filter.statuses.length && !filter.statuses.includes(status)) continue;
      const closed = status === 'done' || status === 'canceled';
      // A card moved into a column goes to its end, so the highest ranks in a closed column are the latest closed.
      const found = await collectVisible(
        closed ? index.order('desc') : index,
        closed ? closedShown : OPEN_MAX,
        async (issue) => {
          if (!(await r.ac.open(issue.folderId))) return false;
          if (status === 'triage' && (await insideTriage(issue))) return false;
          // Counted before the filter, so the choices of labels stay the same whichever is chosen.
          for (const label of new Set(issue.labels.map((l) => l.toLowerCase()))) inUse.set(label, (inUse.get(label) ?? 0) + 1);
          return matchesFilter(issue, filter);
        },
        closed ? CLOSED_COUNT_MAX : undefined,
        READ_MAX,
      );
      if (closed) columns[status] = { shown: found.rows.length, total: found.total, ...(found.capped ? { capped: true } : {}) };
      else truncated ||= found.truncated;
      for (const issue of found.rows) {
        const a = issue.assigneeId;
        if (a && !people.has(a)) people.set(a, await personOf(ctx, a));
        rows.push({ issue: await projectIssueFamily(ctx, r.ac, issue), assignee: a ? people.get(a) : undefined, key: `${r.project.key}-${issue.number}` });
      }
    }
    return {
      rows,
      canEdit: atLeast(r.perms.issues, 'edit'),
      canComment: atLeast(r.perms.issues, 'comment'),
      truncated,
      columns,
      labels: [...inUse]
        .map(([label, count]) => ({ label, count }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
        .slice(0, LABEL_CHOICES),
      reviewRounds: (await reviewRulesOf(ctx, r.project.workspaceId, projectId)).maxRounds,
      triage,
    };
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
    const found = await takeVisible(
      ctx.db.query('issues').withIndex('by_workspaceId_and_assigneeId', (q) => q.eq('workspaceId', workspaceId).eq('assigneeId', me._id)),
      500,
      async (issue) => {
        if (CLOSED.includes(issue.status)) return false;
        if (!projects.has(issue.projectId)) projects.set(issue.projectId, await ctx.db.get('projects', issue.projectId));
        return !!projects.get(issue.projectId) && (await ac.can(issue, 'issues', 'view'));
      },
    );
    return await Promise.all(found.rows.map(async (issue) => {
      const p = projects.get(issue.projectId)!;
      return { issue: await projectIssueFamily(ctx, ac, issue), key: `${p.key}-${issue.number}`, project: { _id: p._id, name: p.name, color: p.color } };
    }));
  },
});

const family = v.object({ _id: v.id('issues'), key: v.string(), title: v.string(), status: issueStatus });

export const get = query({
  args: { issueId: v.id('issues') },
  returns: v.union(
    v.null(),
    v.object({
      issue: schema.doc('issues'),
      key: v.string(),
      assignee: v.optional(person),
      creator: v.optional(person),
      // The agent working on it (KOB-14). The page says when the claim has lapsed.
      claim: v.optional(v.object({ by: v.string(), session: v.optional(v.string()), lapsesAt: v.number() })),
      // The issue it is a sub-issue of (KOB-127), when the reader can see it.
      parent: v.optional(family),
      // Who ticked each "Done when" item, by member id.
      tickers: v.record(v.string(), v.string()),
      canEdit: v.boolean(),
      canComment: v.boolean(),
    }),
  ),
  handler: async (ctx, { issueId }) => {
    const issue = await ctx.db.get('issues', issueId);
    if (!issue) return null;
    const r = await readableProject(ctx, issue.projectId);
    if (!r || !(await r.ac.open(issue.folderId))) return null;
    const parent = await visibleParent(ctx, r.ac, issue);
    const tickers: Record<string, string> = {};
    for (const by of new Set((issue.ticks ?? []).map((t) => t.by))) tickers[by] = (await ctx.db.get('members', by))?.name ?? 'Someone';
    return {
      tickers,
      ...(parent ? { parent: { _id: parent._id, key: `${r.project.key}-${parent.number}`, title: parent.title, status: parent.status } } : {}),
      issue: await projectIssueFamily(ctx, r.ac, issue),
      key: `${r.project.key}-${issue.number}`,
      assignee: await personOf(ctx, issue.assigneeId),
      creator: await personOf(ctx, issue.creatorId),
      ...(issue.claim ? { claim: { ...(await claimHolder(ctx, issue.claim)), lapsesAt: await claimLapsesAt(ctx, issue.claim) } } : {}),
      canEdit: atLeast(r.perms.issues, 'edit'),
      canComment: atLeast(r.perms.issues, 'comment'),
    };
  },
});

/** An issue's sub-issues the reader can see, in the order they were made (KOB-127). */
export const children = query({
  args: { issueId: v.id('issues') },
  returns: v.array(v.object({ ...family.fields, assignee: v.optional(person) })),
  handler: async (ctx, { issueId }) => {
    const issue = await ctx.db.get('issues', issueId);
    if (!issue) return [];
    const r = await readableProject(ctx, issue.projectId);
    if (!r || !(await r.ac.open(issue.folderId))) return [];
    const { rows } = await takeVisible(
      ctx.db.query('issues').withIndex('by_parentId', (q) => q.eq('parentId', issueId)),
      CHILDREN_MAX,
      (c) => c.workspaceId === issue.workspaceId && r.ac.can(c, 'issues', 'view'),
    );
    return await Promise.all(
      rows.map(async (c) => ({ _id: c._id, key: `${r.project.key}-${c.number}`, title: c.title, status: c.status, assignee: await personOf(ctx, c.assigneeId) })),
    );
  },
});

const PARENT_CHOICES = 200;

/** The open issues of its project that an issue could become a sub-issue of: not sub-issues themselves, and not
 *  itself. Newest first. */
export const parentChoices = query({
  args: { issueId: v.id('issues') },
  returns: v.array(family),
  handler: async (ctx, { issueId }) => {
    const issue = await ctx.db.get('issues', issueId);
    if (!issue) return [];
    const r = await readableProject(ctx, issue.projectId);
    if (!r || !(await r.ac.open(issue.folderId))) return [];
    const { rows } = await takeVisible(
      ctx.db.query('issues').withIndex('by_projectId_and_number', (q) => q.eq('projectId', issue.projectId)).order('desc'),
      PARENT_CHOICES,
      async (c) => c._id !== issueId && !c.parentId && !isClosed(c.status) && (await r.ac.open(c.folderId)),
      READ_MAX,
    );
    return rows.map((c) => ({ _id: c._id, key: `${r.project.key}-${c.number}`, title: c.title, status: c.status }));
  },
});

/** Ticks or unticks one item of an issue's "Done when" list (KOB-127). `text` is the item as the ticker saw it, so a
 *  description edited meanwhile is caught rather than the wrong item ticked. */
export async function checkItem(
  ctx: MutationCtx,
  me: Doc<'members'>,
  issueId: Id<'issues'>,
  a: { index: number; text: string; done: boolean; ref?: string },
) {
  const issue = await ctx.db.get('issues', issueId);
  if (!issue || issue.workspaceId !== me.workspaceId) fail('not_found', 'No such issue');
  await assertCanAt(ctx, me, issue, 'issues', 'edit', 'issue');
  const items = checklistOf(issue.description);
  if (!items.length) fail('bad_request', 'This issue has no "Done when" list to tick');
  const item = items[a.index];
  if (!item || item.text !== itemKey(a.text))
    fail('conflict', `The "Done when" list changed since you read it. It has ${items.length} items now; read the issue again.`);
  const ticks = issue.ticks ?? [];
  const tick = ticks.find((t) => t.text === item.text);
  // Ticking a ticked item again only adds what proves it, such as a pull request.
  const ref = a.ref?.trim().slice(0, 300) || tick?.ref;
  if (a.done ? tick?.ref === ref && tick : !tick) return;
  const next = ticks.filter((t) => t.text !== item.text);
  if (a.done) next.push({ text: item.text, by: me._id, at: Date.now(), ...(ref ? { ref } : {}) });
  await ctx.db.patch('issues', issueId, { ticks: next.length ? next : undefined });
  const words = plainItem(item.text);
  const quoted = `“${words.length > 120 ? `${words.slice(0, 119)}…` : words}”`;
  await addActivity(ctx, issueId, {
    authorId: me._id,
    kind: 'change',
    body: a.done ? `ticked ${quoted}${ref ? ` (${ref})` : ''}` : `unticked ${quoted}`,
  });
}

export const check = mutation({
  args: { issueId: v.id('issues'), index: v.number(), text: v.string(), done: v.boolean(), ref: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { issueId, ...a }) => {
    const issue = await ctx.db.get('issues', issueId);
    if (!issue) fail('not_found', 'No such issue');
    await checkItem(ctx, await requireMember(ctx, issue.workspaceId), issueId, a);
    return null;
  },
});

const activityItem = v.object({ entry: schema.doc('issueActivity'), author: v.optional(person), names: v.record(v.string(), v.string()) });

/** Activity by author and by mention, each read once per request however many entries they appear in. A mention is
 *  named only for a member `shown` lets through: one of the issue's workspace whom the reader's directory shows. */
function lookups(ctx: QueryCtx, shown: (m: Doc<'members'>) => Promise<boolean> = async () => false) {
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
        names.set(id, mid ? ctx.db.get('members', mid).then(async (m) => (m && (await shown(m)) ? m.name : null)) : Promise.resolve(null));
      }
      return names.get(id)!;
    },
  };
}

/** Read an existing engine cursor. The row's current time also repairs older rounded cursors. */
async function activityCursor(ctx: QueryCtx, issueId: Id<'issues'>, cursor: string | null | undefined, end = false) {
  if (!cursor || cursor === '_end_cursor') return null;
  const [scope, time, id] = (JSON.parse(cursor) as string[]).map((part) => JSON.parse(part) as unknown);
  if (scope !== issueId || typeof time !== 'number' || typeof id !== 'string') fail('bad_request', 'Invalid activity cursor');
  const entryId = ctx.db.normalizeId('issueActivity', id);
  const entry = entryId ? await ctx.db.get('issueActivity', entryId) : null;
  const step = 10 ** (Math.floor(Math.log10(Math.abs(time))) - 14);
  return { time: entry?.issueId === issueId ? entry._creationTime : time + (end ? -step : step), id };
}

/** An issue's activity, newest first, a page at a time. The first page is what is current. */
export const activity = query({
  args: { issueId: v.id('issues'), paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(activityItem),
  handler: async (ctx, { issueId, paginationOpts }) => {
    const issue = await ctx.db.get('issues', issueId);
    const r = issue ? await readableProject(ctx, issue.projectId) : null;
    if (!issue || !r || !(await r.ac.open(issue.folderId))) return { page: [], isDone: true, continueCursor: '' };
    const { cursor, endCursor, numItems } = paginationOpts;
    if (numItems < 0) fail('bad_request', `numItems must be a positive number, not ${numItems}`);
    const page = [];
    let continueCursor = '_end_cursor';
    if (cursor !== continueCursor) {
      const first = await activityCursor(ctx, issueId, cursor);
      const end = await activityCursor(ctx, issueId, endCursor, true);
      const rows = ctx.db.query('issueActivity').withIndex('by_issueId', (q) => {
        const issue = q.eq('issueId', issueId);
        return first ? issue.lte('_creationTime', first.time) : issue;
      }).order('desc');
      const directory = await directoryOf(ctx, r.me);
      const cache = lookups(ctx, async (m) => m.workspaceId === issue.workspaceId && (!directory || (await directory(m))));
      const limit = Math.min(1000, Math.max(1, Math.ceil(numItems)));
      for await (const entry of rows) {
        const time = entry._creationTime;
        if (first && time === first.time && entry._id >= first.id) continue;
        if (end && (time < end.time || (time === end.time && entry._id < end.id))) break;
        if (!(await visibleFamilyActivity(ctx, r.ac, entry))) continue;
        if (!end && page.length === limit) {
          const last = page[page.length - 1].entry;
          continueCursor = JSON.stringify([issueId, last._creationTime, last._id].map((value) => JSON.stringify(value)));
          break;
        }
        const names: Record<string, string> = {};
        for (const id of mentionIds(entry.body)) {
          const name = await cache.name(id);
          if (name) names[id] = name;
        }
        const { relatedIssueId: _relatedIssueId, ...shown } = entry;
        page.push({ entry: shown, author: entry.authorId ? await cache.person(entry.authorId) : undefined, names });
      }
      if (end) continueCursor = endCursor!;
    }
    return { page, continueCursor, isDone: continueCursor === '_end_cursor', pageStatus: null, splitCursor: null };
  },
});

export async function nextRank(ctx: QueryCtx, projectId: Id<'projects'>, status: Status) {
  const last = await ctx.db
    .query('issues')
    .withIndex('by_projectId_and_status_and_rank', (q) => q.eq('projectId', projectId).eq('status', status))
    .order('desc')
    .first();
  return (last?.rank ?? 0) + 1024;
}

/** Someone an issue can be given to: in the workspace, and able to see the issue where it is filed. */
export async function validAssignee(ctx: QueryCtx, project: Doc<'projects'>, folderId: Id<'folders'> | undefined, id: Id<'members'> | undefined) {
  if (!id) return undefined;
  const m = await ctx.db.get('members', id);
  if (!m || m.workspaceId !== project.workspaceId || m.removed) fail('bad_request', 'That person is not in this workspace');
  if (m.archivedAt) fail('bad_request', `${m.name} is archived. Restore it on the Agents page to give it work.`);
  const theirs = access(ctx, m);
  if (!atLeast((await theirs.perms(project._id)).issues, 'view') || !(await theirs.open(folderId)))
    fail('bad_request', `${m.name} cannot see issues in ${project.name}${folderId ? ' in that folder' : ''}. Give them access first.`);
  return m;
}

const ASSIGNABLE_READ = 1000;

/** Who an issue filed here can be given to: the people and agents who can see it (validAssignee's rule). */
export const assignable = query({
  args: { projectId: v.id('projects'), folderId: v.optional(v.id('folders')) },
  returns: v.array(v.id('members')),
  handler: async (ctx, { projectId, folderId }) => {
    const r = await readableProject(ctx, projectId);
    if (!r || !(await r.ac.open(folderId))) return [];
    const out: Id<'members'>[] = [];
    // A guest is told only of whom the directory shows them (lib/directory.ts).
    const sees = await directoryOf(ctx, r.me);
    for (const kind of ['human', 'agent'] as const) {
      const { rows } = await takeVisible(currentMembers(ctx, r.project.workspaceId, kind), ASSIGNABLE_READ, async (m) => {
        if (sees && !(await sees(m))) return false;
        const theirs = access(ctx, m);
        return atLeast((await theirs.perms(projectId)).issues, 'view') && (await theirs.open(folderId));
      });
      out.push(...rows.map((m) => m._id));
    }
    return out;
  },
});

/** What a change to many issues at once tells people. `tellAll` sends it when the change is done: one item each,
 *  rather than one an issue (KOB-52). */
export type Told = {
  assigned: { assignee: Doc<'members'>; issue: Doc<'issues'>; key: string }[];
  done: { issue: Doc<'issues'>; key: string }[];
};

/** `items` by `key`, each group in the order it came. */
function grouped<T, K>(items: T[], key: (t: T) => K) {
  const out = new Map<K, T[]>();
  for (const t of items) out.set(key(t), [...(out.get(key(t)) ?? []), t]);
  return out;
}

/** How many issues one item names by key; the rest are counted. */
const KEYS_NAMED = 10;

/** Keys to quote in one item: the first ten, and how many more. */
function keysText(keys: string[]) {
  return keys.length > KEYS_NAMED
    ? `${keys.slice(0, KEYS_NAMED).join(', ')} and ${keys.length - KEYS_NAMED} more`
    : keys.join(', ');
}

/** The issues an item names by key, so the inbox shows it only to someone who can still see each (access.ts, seesNotice). */
const named = (items: { issue: Doc<'issues'> }[]) => items.slice(0, KEYS_NAMED).map((t) => t.issue._id);

/** How many runs `tellAll` starts: one for each place an agent's newly given issues are in (onAgentGivenIssues). */
export function runsToStart(me: Doc<'members'>, told: Told) {
  const given = told.assigned.filter((t) => t.assignee.kind === 'agent' && t.assignee._id !== me._id && !openQueueJob(t.issue));
  return new Set(given.map((t) => `${t.assignee._id}/${t.issue.projectId}/${t.issue.folderId ?? ''}`)).size;
}

/** Each person given issues hears once, and an agent given several gets one run for them (onAgentGivenIssues).
 *  Whoever filed issues now done hears once. One issue is told as it is when changed alone. With `runs` false
 *  (an Undo), an agent given its issues back is told in its inbox and starts no run nobody asked for. */
export async function tellAll(ctx: MutationCtx, me: Doc<'members'>, told: Told, runs = true) {
  const assigned = grouped(told.assigned, (t) => t.assignee._id);
  for (const given of assigned.values()) {
    const { assignee } = given[0];
    if (given.length === 1) {
      await tellAssignee(ctx, me, given[0].issue, given[0].key, assignee, runs);
      continue;
    }
    await notify(ctx, assignee._id, {
      workspaceId: me.workspaceId,
      kind: 'assigned',
      actorId: me._id,
      title: `${given.length} issues`,
      preview: `${me.name} assigned ${assignee._id === me._id ? 'themselves' : 'you'} ${keysText(given.map((t) => t.key))}`,
      issueIds: named(given),
    });
    if (runs && assignee.kind === 'agent' && assignee._id !== me._id)
      await onAgentGivenIssues(ctx, { agent: assignee, by: me, issues: given.map((t) => t.issue).filter((i) => !openQueueJob(i)) });
  }
  const done = grouped(
    told.done.filter((t) => t.issue.creatorId !== me._id),
    (t) => t.issue.creatorId,
  );
  for (const [creatorId, all] of done) {
    const creator = await ctx.db.get('members', creatorId);
    if (!creator || creator.removed) continue;
    // Only the issues they can still see are counted: a count must not tell of one they cannot.
    const theirs = access(ctx, creator);
    const finished: typeof all = [];
    for (const t of all) if (await theirs.can(t.issue, 'issues', 'view')) finished.push(t);
    if (!finished.length) continue;
    const one = finished.length === 1 ? finished[0] : null;
    await notify(ctx, creatorId, {
      workspaceId: me.workspaceId,
      kind: 'comment',
      actorId: me._id,
      title: one ? `${one.key} ${one.issue.title}` : `${finished.length} of your issues are done`,
      preview: one ? `${me.name} marked it done` : `${me.name} marked ${keysText(finished.map((t) => t.key))} done`,
      issueId: one?.issue._id,
      issueIds: one ? undefined : named(finished),
    });
  }
}

async function tellAssignee(ctx: MutationCtx, me: Doc<'members'>, issue: Doc<'issues'>, key: string, assignee: Doc<'members'>, runs = true) {
  await notify(ctx, assignee._id, {
    workspaceId: issue.workspaceId,
    kind: 'assigned',
    actorId: me._id,
    title: `${key} ${issue.title}`,
    preview: `${me.name} assigned this to ${assignee._id === me._id ? 'themselves' : 'you'}`,
    issueId: issue._id,
  });
  if (runs && assignee.kind === 'agent' && assignee._id !== me._id && !openQueueJob(issue)) await onAgentAddressed(ctx, { agent: assignee, by: me, issueId: issue._id });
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
  /** Makes it a sub-issue of this issue, in the same project (KOB-127). */
  parentId?: Id<'issues'>;
};

/** The issue a new or changed one is to sit under, checked: the member can edit it, and the family stays one level
 *  deep inside one project. */
async function parentFor(ctx: MutationCtx, me: Doc<'members'>, parentId: Id<'issues'>, child: Doc<'issues'> | null, projectId: Id<'projects'>) {
  const parent = await ctx.db.get('issues', parentId);
  if (!parent || parent.workspaceId !== me.workspaceId) fail('not_found', 'No such parent issue');
  await assertCanAt(ctx, me, parent, 'issues', 'edit', 'parent issue');
  await assertParent(ctx, parent, child, projectId);
  return parent;
}

/** Whether agents' issues wait for a person in this workspace: off unless an owner or admin turned it on in Settings
 *  (KOB-162, off by default since KOB-174). */
export async function triageIsOn(ctx: QueryCtx, workspaceId: Id<'workspaces'>) {
  return (await ctx.db.get('workspaces', workspaceId))?.agentTriage === true;
}

/** Where an issue someone files starts (KOB-126). An agent's finding waits in Triage for a person, as do findings
 *  filed under a parent still in Triage. Work an agent hands to someone, has started itself, or files under an accepted
 *  issue does not wait. With Triage off nothing waits. */
export function landsIn(me: Doc<'members'>, asked: Status, assigned: boolean, parent: Doc<'issues'> | null, triage: boolean): Status {
  if (!triage || (asked !== 'backlog' && asked !== 'todo')) return asked;
  if (parent) return parent.status === 'triage' ? 'triage' : asked;
  return me.kind === 'agent' && !assigned ? 'triage' : asked;
}

/** Create as a member — used by the browser and by agents over the API. */
export async function createIssue(ctx: MutationCtx, me: Doc<'members'>, a: CreateIssueArgs) {
  const project = await ctx.db.get('projects', a.projectId);
  if (!project || project.workspaceId !== me.workspaceId) fail('not_found', 'No such project');
  if (a.folderId) await visibleFolder(access(ctx, me), a.folderId, project._id);
  await assertCanAt(ctx, me, { projectId: project._id, folderId: a.folderId }, 'issues', 'edit');
  const title = a.title.trim().slice(0, 300);
  if (!title) fail('bad_request', 'Give the issue a title');
  const assignee = await validAssignee(ctx, project, a.folderId, a.assigneeId);
  const parent = a.parentId ? await parentFor(ctx, me, a.parentId, null, project._id) : null;
  const status = landsIn(me, a.status ?? 'todo', !!assignee, parent, await triageIsOn(ctx, me.workspaceId));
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
    priority: validPriority(a.priority ?? 0),
    assigneeId: assignee?._id,
    creatorId: me._id,
    dueDate: validDate(a.dueDate),
    labels: cleanLabels(a.labels ?? []),
    rank: await nextRank(ctx, project._id, status),
    completedAt: status === 'done' ? Date.now() : undefined,
    parentId: parent?._id,
  });
  const issue = (await ctx.db.get('issues', id))!;
  if (parent) {
    await recountChildren(ctx, parent._id);
    await addActivity(ctx, parent._id, { authorId: me._id, kind: 'change', body: `added sub-issue ${project.key}-${number}`, relatedIssueId: id });
  }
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
    parentId: v.optional(v.id('issues')),
  },
  returns: v.object({ id: v.id('issues'), key: v.string() }),
  handler: async (ctx, a) => {
    const project = await ctx.db.get('projects', a.projectId);
    if (!project) fail('not_found', 'No such project');
    const me = await requireMember(ctx, project.workspaceId);
    return await createIssue(ctx, me, a);
  },
});

/** A refused value, short enough to quote back in an error. */
export const shown = (x: unknown) => (typeof x === 'string' ? JSON.stringify(x.slice(0, 40)) : String(JSON.stringify(x)).slice(0, 40));

/** 0 (none) to 4 (low), whole numbers. Anything else is refused: bending 9 to 4 or 2.5 to 3 files an
 *  issue under a priority nobody chose. */
export function validPriority(p: unknown): number {
  if (typeof p !== 'number' || !Number.isInteger(p) || p < 0 || p > 4)
    fail('bad_request', `priority must be a whole number from 0 to 4 (0 none, 1 urgent, 2 high, 3 medium, 4 low); got ${shown(p)}`);
  return p;
}
function validDate(d: string | undefined) {
  if (!d) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) fail('bad_request', 'Dates are YYYY-MM-DD');
  return d;
}
export const LABEL_MAX = 30;
export const LABELS_MAX = 10;
/** Labels are kept lower case and once each. One that is too long, or too many, is refused rather than cut. */
function cleanLabels(labels: string[]) {
  const clean = [...new Set(labels.map((l) => l.trim().toLowerCase()).filter(Boolean))];
  const long = clean.find((l) => l.length > LABEL_MAX);
  if (long) fail('bad_request', `Labels can be at most ${LABEL_MAX} characters: "${long}" has ${long.length}`);
  if (clean.length > LABELS_MAX) fail('bad_request', `An issue can have at most ${LABELS_MAX} labels, not ${clean.length}`);
  return clean;
}

export type UpdateIssueArgs = {
  title?: string;
  description?: string;
  /** The description revision the writer read. A save over a newer description is refused. */
  descriptionRevision?: number;
  status?: Status;
  priority?: number;
  assigneeId?: Id<'members'> | null;
  dueDate?: string | null;
  labels?: string[];
  /** The agent session making the change, so a claim another session holds is kept (KOB-14). */
  sessionId?: Id<'liveSessions'>;
  runId?: Id<'runs'>;
  /** Makes it a sub-issue of this issue, or with null no one's (KOB-127). */
  parentId?: Id<'issues'> | null;
  /** Closes a parent whose sub-issues are still open. Without it, that is refused. */
  closeWithOpenChildren?: boolean;
  /** What the activity says of the status change, in place of "moved it from … to …" (a triage decision). */
  statusNote?: string;
};

/** Change an issue as a member. Each visible change is written to the activity. With `told`, whoever should hear of it
 *  is noted there for `tellAll`, so a change to many issues tells each person once. */
export async function updateIssue(
  ctx: MutationCtx,
  me: Doc<'members'>,
  issueId: Id<'issues'>,
  a: UpdateIssueArgs,
  fromQueue = false,
  told?: Told,
) {
  const issue = await ctx.db.get('issues', issueId);
  if (!issue || issue.workspaceId !== me.workspaceId) fail('not_found', 'No such issue');
  await assertCanAt(ctx, me, issue, 'issues', 'edit', 'issue');
  if (openQueueJob(issue) && !fromQueue && ((a.status !== undefined && a.status !== issue.status) || (a.assigneeId !== undefined && (a.assigneeId ?? undefined) !== issue.assigneeId)))
    fail('conflict', 'Use Work queue to claim, review or cancel this issue');
  const moves = (a.status !== undefined && a.status !== issue.status) || (a.assigneeId !== undefined && (a.assigneeId ?? undefined) !== issue.assigneeId);
  if (moves && issue.claim) await assertMayMoveClaimed(ctx, me, issue.claim, a.runId, a.sessionId);
  // Accepted work keeps the scope its reviewer signed off. Canceled work hands the issue back.
  if ((openQueueJob(issue) || issue.workQueue?.state === 'accepted') && ((a.title !== undefined && a.title !== issue.title) || (a.description !== undefined && a.description !== (issue.description ?? ''))))
    fail('conflict', openQueueJob(issue) ? 'Queued scope is fixed. Cancel this job and create a new issue to change it' : 'Reviewed scope is fixed. Create a new issue to change it');
  const project = (await ctx.db.get('projects', issue.projectId))!;
  const key = `${project.key}-${issue.number}`;
  // A finding leaves Triage by a person's decision (KOB-126). The agent that filed it may start work on it or withdraw
  // it, but not accept it; other agents wait. With Triage off (the default), what waits there is anyone's to take.
  if (issue.status === 'triage' && me.kind === 'agent' && a.status !== undefined && a.status !== 'triage' && (await triageIsOn(ctx, me.workspaceId))) {
    const accepting = a.status === 'backlog' || a.status === 'todo';
    if (issue.creatorId !== me._id || accepting)
      fail(
        'conflict',
        `${key} is waiting for triage: a person accepts it, closes it as a duplicate or declines it first.${accepting ? '' : ' To file work you will do yourself, assign it to yourself as you file it.'}`,
      );
  }
  if (a.status === 'done' && issue.status !== 'done') assertNoBlockingFindings(me, issue, key);
  // The work queue closes what its review accepted, whatever the sub-issues say.
  if (a.status !== undefined && isClosed(a.status) && !isClosed(issue.status) && !fromQueue && !a.closeWithOpenChildren)
    await assertMayClose(ctx, me, issue, key);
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
  if (a.description !== undefined && a.description.slice(0, 50000) !== (issue.description ?? '')) {
    const revision = issue.descriptionRevision ?? 0;
    if (a.descriptionRevision !== undefined && a.descriptionRevision !== revision)
      fail('conflict', 'The description changed since you opened it. Copy your text, reload, and add it to the new version.');
    await keepDescription(ctx, issue);
    patch.description = a.description.slice(0, 50000);
    patch.descriptionRevision = revision + 1;
    patch.descriptionBy = me._id;
    changes.push('edited the description');
    // A tick stays with its item's words, so it goes when the edit takes the item away.
    const items = new Set(checklistOf(patch.description).map((i) => i.text));
    const ticks = (issue.ticks ?? []).filter((t) => items.has(t.text));
    if (ticks.length !== (issue.ticks ?? []).length) patch.ticks = ticks.length ? ticks : undefined;
  }
  if (a.status !== undefined && a.status !== issue.status) {
    patch.status = a.status;
    patch.statusAt = Date.now();
    patch.rank = await nextRank(ctx, issue.projectId, a.status);
    patch.completedAt = a.status === 'done' ? Date.now() : undefined;
    changes.push(
      a.statusNote ??
        (issue.status === 'triage' && (a.status === 'backlog' || a.status === 'todo')
          ? `accepted it into ${STATUS_LABEL[a.status]}`
          : `moved it from ${STATUS_LABEL[issue.status]} to ${STATUS_LABEL[a.status]}`),
    );
  }
  if (a.priority !== undefined && validPriority(a.priority) !== issue.priority) {
    patch.priority = a.priority;
    changes.push(`set priority to ${PRIORITY_LABEL[patch.priority]}`);
  }
  let newAssignee: Doc<'members'> | undefined;
  if (a.assigneeId !== undefined && (a.assigneeId ?? undefined) !== issue.assigneeId) {
    newAssignee = await validAssignee(ctx, project, issue.folderId, a.assigneeId ?? undefined);
    patch.assigneeId = newAssignee?._id;
    changes.push(newAssignee ? `assigned it to ${newAssignee.name}` : 'unassigned it');
  }
  if (a.dueDate !== undefined && (a.dueDate ?? undefined) !== issue.dueDate) {
    patch.dueDate = validDate(a.dueDate ?? undefined);
    changes.push(patch.dueDate ? `set the due date to ${patch.dueDate}` : 'removed the due date');
  }
  if (a.labels !== undefined) {
    const next = cleanLabels(a.labels);
    if (next.length !== issue.labels.length || next.some((l, i) => l !== issue.labels[i])) {
      patch.labels = next;
      changes.push(next.length ? `set labels to ${next.join(', ')}` : 'removed the labels');
    }
  }
  let parent: Doc<'issues'> | null = null;
  let familyNote: { body: string; relatedIssueId?: Id<'issues'> } | undefined;
  const oldParent = issue.parentId ? await ctx.db.get('issues', issue.parentId) : null;
  if (a.parentId !== undefined && (a.parentId ?? undefined) !== issue.parentId) {
    if (oldParent) await assertCanAt(ctx, me, oldParent, 'issues', 'edit', 'parent issue'); // leaving writes on it too (kob-515)
    parent = a.parentId ? await parentFor(ctx, me, a.parentId, issue, issue.projectId) : null;
    patch.parentId = parent?._id;
    familyNote = { body: parent ? `made it a sub-issue of ${await keyOf(ctx, parent)}` : `took it out of ${oldParent ? await keyOf(ctx, oldParent) : 'its parent'}`, relatedIssueId: (parent ?? oldParent)?._id };
  }
  if (!Object.keys(patch).length) return;
  // Finishing it, handing it back or giving it to someone else ends the claim. Review keeps it.
  const handedOn = patch.status !== undefined && patch.status !== 'in_progress' && patch.status !== 'in_review';
  if (issue.claim && (handedOn || ('assigneeId' in patch && patch.assigneeId !== issue.claim.memberId))) patch.claim = undefined;
  await ctx.db.patch('issues', issueId, patch);
  for (const c of changes) await addActivity(ctx, issueId, { authorId: me._id, kind: 'change', body: c });
  if (familyNote) {
    await addActivity(ctx, issueId, { authorId: me._id, kind: 'change', ...familyNote });
    if (oldParent) await addActivity(ctx, oldParent._id, { authorId: me._id, kind: 'change', body: `removed sub-issue ${key}`, relatedIssueId: issueId });
    if (parent) await addActivity(ctx, parent._id, { authorId: me._id, kind: 'change', body: `added sub-issue ${key}`, relatedIssueId: issueId });
    await recountChildren(ctx, parent?._id);
  }
  if ('parentId' in patch || patch.status !== undefined) await recountChildren(ctx, issue.parentId);

  const updated = (await ctx.db.get('issues', issueId))!;
  if (told) {
    if (newAssignee) told.assigned.push({ assignee: newAssignee, issue: updated, key });
    if (patch.status === 'done') told.done.push({ issue: updated, key });
    return;
  }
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

/** Where a change GitHub made came from: the person on GitHub, and the pull request. */
export type GitHubCause = { login?: string; url: string; what: string };

/**
 * GitHub moves an issue (docs/github.md): a linked pull request opened or merged. Written on the
 * activity as GitHub's, with no member. The caller decides the move is forward only.
 */
export async function moveFromGitHub(ctx: MutationCtx, issue: Doc<'issues'>, status: Status, cause: GitHubCause) {
  await moveFromOutside(ctx, issue, status, { github: { login: cause.login, url: cause.url } }, cause.what, 'on GitHub');
}

/** A linked service moves an issue it opened (what's true?, docs/whats-true.md). Written on the activity as the
 *  service's, with no member, and linked to the record that moved it. */
export async function moveFromService(ctx: MutationCtx, issue: Doc<'issues'>, status: Status, source: { name: string; url: string }, what: string) {
  await moveFromOutside(ctx, issue, status, { source }, what, `in ${source.name}`);
}

async function moveFromOutside(
  ctx: MutationCtx,
  issue: Doc<'issues'>,
  status: Status,
  by: { github: { login?: string; url: string } } | { source: { name: string; url: string } },
  what: string,
  where: string,
) {
  // A pull request event cannot stand in for the queue's independent review.
  if (openQueueJob(issue)) return;
  if (issue.status === status) return;
  await ctx.db.patch('issues', issue._id, {
    status,
    statusAt: Date.now(),
    rank: await nextRank(ctx, issue.projectId, status),
    completedAt: status === 'done' ? Date.now() : undefined,
  });
  await recountChildren(ctx, issue.parentId);
  await addActivity(ctx, issue._id, {
    ...by,
    kind: 'change',
    body: `moved it from ${STATUS_LABEL[issue.status]} to ${STATUS_LABEL[status]}: ${what}`,
  });
  // Done, or In review because a merge left a "Done when" list to confirm: either way its creator hears.
  if (status === 'done' || status === 'in_review') {
    const project = (await ctx.db.get('projects', issue.projectId))!;
    await notify(ctx, issue.creatorId, {
      workspaceId: issue.workspaceId,
      kind: 'comment',
      title: `${project.key}-${issue.number} ${issue.title}`,
      preview: `${STATUS_LABEL[status]} ${where}: ${what}`,
      issueId: issue._id,
    });
  }
}

const DESCRIPTIONS_KEPT = 50;

/** Keeps the description an edit replaces, and only the latest few of those per issue. */
async function keepDescription(ctx: MutationCtx, issue: Doc<'issues'>) {
  if (!issue.description) return;
  await ctx.db.insert('issueDescriptions', {
    issueId: issue._id,
    revision: issue.descriptionRevision ?? 0,
    description: issue.description,
    authorId: issue.descriptionBy ?? issue.creatorId,
  });
  const kept = await ctx.db
    .query('issueDescriptions')
    .withIndex('by_issueId_and_revision', (q) => q.eq('issueId', issue._id))
    .order('desc')
    .take(DESCRIPTIONS_KEPT + 5);
  for (const old of kept.slice(DESCRIPTIONS_KEPT)) await ctx.db.delete('issueDescriptions', old._id);
}

/** The descriptions an issue had before its current one, newest first. */
export const descriptionHistory = query({
  args: { issueId: v.id('issues') },
  returns: v.array(
    v.object({ revision: v.number(), description: v.string(), author: v.optional(person), savedAt: v.number() }),
  ),
  handler: async (ctx, { issueId }) => {
    const issue = await ctx.db.get('issues', issueId);
    const r = issue ? await readableProject(ctx, issue.projectId) : null;
    if (!issue || !r || !(await r.ac.open(issue.folderId))) return [];
    const rows = await ctx.db
      .query('issueDescriptions')
      .withIndex('by_issueId_and_revision', (q) => q.eq('issueId', issueId))
      .order('desc')
      .take(DESCRIPTIONS_KEPT);
    const cache = lookups(ctx);
    return await Promise.all(
      rows.map(async (row) => ({
        revision: row.revision,
        description: row.description,
        author: await cache.person(row.authorId),
        savedAt: row._creationTime,
      })),
    );
  },
});

export const update = mutation({
  args: {
    issueId: v.id('issues'),
    title: v.optional(v.string()),
    description: v.optional(v.string()),
    descriptionRevision: v.optional(v.number()),
    status: v.optional(issueStatus),
    priority: v.optional(v.number()),
    assigneeId: v.optional(v.union(v.id('members'), v.null())),
    dueDate: v.optional(v.union(v.string(), v.null())),
    labels: v.optional(v.array(v.string())),
    parentId: v.optional(v.union(v.id('issues'), v.null())),
    closeWithOpenChildren: v.optional(v.boolean()),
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

const DUPLICATE_CHOICES = 200;

/** The open issues of its project that a finding in Triage could be a duplicate of, likeliest first by title. */
export const duplicateChoices = query({
  args: { issueId: v.id('issues') },
  returns: v.array(v.object({ ...family.fields, likely: v.boolean() })),
  handler: async (ctx, { issueId }) => {
    const issue = await ctx.db.get('issues', issueId);
    if (!issue) return [];
    const r = await readableProject(ctx, issue.projectId);
    if (!r || !(await r.ac.open(issue.folderId))) return [];
    const { rows } = await takeVisible(
      ctx.db.query('issues').withIndex('by_projectId_and_number', (q) => q.eq('projectId', issue.projectId)).order('desc'),
      DUPLICATE_CHOICES,
      async (c) => c._id !== issueId && c.parentId !== issueId && !isClosed(c.status) && (await r.ac.open(c.folderId)),
      READ_MAX,
    );
    const words = wordsOf(issue.title);
    return rows
      .map((c) => ({ c, score: likeness(words, wordsOf(c.title)) }))
      .sort((a, b) => b.score - a.score)
      .map(({ c, score }) => ({ _id: c._id, key: `${r.project.key}-${c.number}`, title: c.title, status: c.status, likely: score >= LIKELY }));
  },
});

export type TriageDecision =
  | { decision: 'accept'; status?: 'backlog' | 'todo' }
  | { decision: 'duplicate'; duplicateOf: Id<'issues'> }
  | { decision: 'decline'; reason: string };

/** A person's decision on an issue waiting in Triage (KOB-126): accept it into Backlog or Todo, close it as a duplicate
 *  of another issue, or decline it with a reason. A parent's findings still in Triage are accepted or declined with
 *  it. Each decision is on the activity. */
export async function triageIssue(ctx: MutationCtx, me: Doc<'members'>, issueId: Id<'issues'>, d: TriageDecision) {
  const issue = await ctx.db.get('issues', issueId);
  if (!issue || issue.workspaceId !== me.workspaceId) fail('not_found', 'No such issue');
  await assertCanAt(ctx, me, issue, 'issues', 'edit', 'issue');
  const key = await keyOf(ctx, issue);
  if (me.kind === 'agent') fail('forbidden', `A person triages ${key}: agents file issues, and people decide which to take on.`);
  if (issue.status !== 'triage') fail('conflict', `${key} is not waiting for triage. It is ${STATUS_LABEL[issue.status]}.`);
  const waiting = (await childrenOf(ctx, issue._id)).filter((c) => c.status === 'triage');
  if (d.decision === 'accept') {
    const status = d.status ?? 'todo';
    for (const c of waiting) await updateIssue(ctx, me, c._id, { status, statusNote: `accepted it into ${STATUS_LABEL[status]} with ${key}` });
    await updateIssue(ctx, me, issueId, { status });
    return;
  }
  if (d.decision === 'decline') {
    const reason = d.reason.trim().slice(0, 500);
    if (!reason) fail('bad_request', 'Say why it is declined, so whoever filed it knows');
    for (const c of waiting) await updateIssue(ctx, me, c._id, { status: 'canceled', statusNote: `declined it with ${key}: ${reason}` });
    await updateIssue(ctx, me, issueId, { status: 'canceled', statusNote: `declined it: ${reason}`, closeWithOpenChildren: true });
    return;
  }
  const original = await ctx.db.get('issues', d.duplicateOf);
  if (!original || original.workspaceId !== me.workspaceId) fail('not_found', 'No such issue to close it as a duplicate of');
  await assertCanAt(ctx, me, original, 'issues', 'view', 'issue');
  if (original._id === issue._id) fail('bad_request', 'An issue cannot be a duplicate of itself');
  const originalKey = await keyOf(ctx, original);
  if (waiting.length) fail('conflict', `${key} has findings of its own waiting for triage. Decline it, or triage them first.`);
  await updateIssue(ctx, me, issueId, { status: 'canceled', statusNote: `closed it as a duplicate of ${originalKey}`, closeWithOpenChildren: true });
  await ctx.db.patch('issues', issueId, { duplicateOf: original._id });
  await addActivity(ctx, original._id, { authorId: me._id, kind: 'change', body: `closed ${key} as a duplicate of this` });
}

export const triage = mutation({
  args: {
    issueId: v.id('issues'),
    decision: v.union(v.literal('accept'), v.literal('duplicate'), v.literal('decline')),
    status: v.optional(v.union(v.literal('backlog'), v.literal('todo'))),
    duplicateOf: v.optional(v.id('issues')),
    reason: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { issueId, decision, status, duplicateOf, reason }) => {
    const issue = await ctx.db.get('issues', issueId);
    if (!issue) fail('not_found', 'No such issue');
    const me = await requireMember(ctx, issue.workspaceId);
    if (decision === 'duplicate' && !duplicateOf) fail('bad_request', 'Name the issue it duplicates');
    await triageIssue(
      ctx,
      me,
      issueId,
      decision === 'accept' ? { decision, status } : decision === 'duplicate' ? { decision, duplicateOf: duplicateOf! } : { decision, reason: reason ?? '' },
    );
    return null;
  },
});

/** A card a drop is placed beside must still be in the column dropped into. Someone may have moved it meanwhile. */
async function beside(ctx: QueryCtx, ac: Access, issue: Doc<'issues'>, id: Id<'issues'>, status: Status) {
  if (id === issue._id) fail('bad_request', 'A card cannot be placed beside itself');
  const card = await ctx.db.get('issues', id);
  if (!card || card.projectId !== issue.projectId || card.status !== status || !(await ac.can(card, 'issues', 'view')))
    fail('conflict', 'That card has moved. Refresh the board and try again');
  return card;
}

/** Spreads the cards immediately beside a drop until there is room. Their relative order stays the same. */
async function reorder(ctx: MutationCtx, issue: Doc<'issues'>, status: Status, above: Doc<'issues'> | null) {
  let pending = issue._id;
  let upper = above?.rank;
  const ranks: { id: Id<'issues'>; rank: number }[] = [];
  const column = ctx.db.query('issues').withIndex('by_projectId_and_status_and_rank', (q) => {
    const range = q.eq('projectId', issue.projectId).eq('status', status);
    return above ? range.gt('rank', above.rank) : range;
  });
  for await (const card of column) {
    if (card._id === issue._id) continue;
    const rank = upper === undefined ? card.rank - 1024 : (upper + card.rank) / 2;
    if ((upper === undefined || upper < rank) && rank < card.rank) {
      ranks.push({ id: pending, rank });
      break;
    }
    ranks.push({ id: pending, rank: card.rank });
    pending = card._id;
    upper = card.rank;
  }
  if (ranks[ranks.length - 1]?.id !== pending)
    ranks.push({ id: pending, rank: (upper ?? 0) + Math.max(1024, Math.abs(upper ?? 0) * Number.EPSILON) });
  for (const { id, rank } of ranks) await ctx.db.patch('issues', id, { rank });
}

/** The card right next to `card` in its whole column, filtered or not: the next one down, or up. */
async function neighbour(ctx: QueryCtx, issue: Doc<'issues'>, card: Doc<'issues'>, down: boolean) {
  const rows = await ctx.db
    .query('issues')
    .withIndex('by_projectId_and_status_and_rank', (q) => {
      const column = q.eq('projectId', card.projectId).eq('status', card.status);
      return down ? column.gt('rank', card.rank) : column.lt('rank', card.rank);
    })
    .order(down ? 'asc' : 'desc')
    .take(2);
  return rows.find((c) => c._id !== issue._id) ?? null;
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
    await moveIssueFor(ctx, await requireMember(ctx, issue.workspaceId), issue, status, before, after);
    return null;
  },
});

/** Puts an issue in a column, just below the card `before` or just above the card `after`, as a drag on
 *  the board does. The app and the agent API both move cards with it. */
export async function moveIssueFor(
  ctx: MutationCtx,
  me: Doc<'members'>,
  issue: Doc<'issues'>,
  status: Status,
  before?: Id<'issues'>,
  after?: Id<'issues'>,
) {
  const issueId = issue._id;
  await assertCanAt(ctx, me, issue, 'issues', 'edit', 'issue');
  const ac = access(ctx, me);
  const above = before ? await beside(ctx, ac, issue, before, status) : null;
  const below = after ? await beside(ctx, ac, issue, after, status) : null;
  // Dropping back beside the same visible card leaves the issue untouched, even with hidden cards in the gap.
  const anchor = above ?? below;
  if (anchor && status === issue.status && (above ? above.rank < issue.rank : issue.rank < anchor.rank)) {
    const low = Math.min(anchor.rank, issue.rank);
    const high = Math.max(anchor.rank, issue.rank);
    const { rows } = await takeVisible(
      ctx.db.query('issues').withIndex('by_projectId_and_status_and_rank', (q) =>
        q.eq('projectId', issue.projectId).eq('status', status).gt('rank', low).lt('rank', high)),
      1,
      (card) => ac.can(card, 'issues', 'view'),
    );
    if (!rows.length) return;
  }
  if (status !== issue.status) await updateIssue(ctx, me, issueId, { status });
  // A filtered board shows only some cards, so the cards dropped between may have hidden ones
  // between them. The card goes right after the one above (or right before the one below), between
  // it and its real neighbour, so it never lands on a hidden card's rank.
  const [upper, lower] = above
    ? [above, await neighbour(ctx, issue, above, true)]
    : below
      ? [await neighbour(ctx, issue, below, false), below]
      : [null, null];
  if (!upper && !lower) return;
  const rank = !upper ? lower.rank - 1024 : !lower ? upper.rank + 1024 : (upper.rank + lower.rank) / 2;
  // Halving runs out of floating-point room after about 40 drops into one gap. Then nearby ranks are spread out.
  if ((!upper || upper.rank < rank) && (!lower || rank < lower.rank)) await ctx.db.patch('issues', issueId, { rank });
  else await reorder(ctx, issue, status, upper);
  await touchIssue(ctx, issueId);
}

export async function commentOn(ctx: MutationCtx, me: Doc<'members'>, issueId: Id<'issues'>, body: string) {
  const issue = await ctx.db.get('issues', issueId);
  if (!issue || issue.workspaceId !== me.workspaceId) fail('not_found', 'No such issue');
  await assertCanAt(ctx, me, issue, 'issues', 'comment', 'issue');
  const text = body.trim().slice(0, 20000);
  if (!text) fail('bad_request', 'Write something first');
  await addActivity(ctx, issueId, { authorId: me._id, kind: 'comment', body: text });
  const project = (await ctx.db.get('projects', issue.projectId))!;
  const key = `${project.key}-${issue.number}`;
  const names = new Map<string, string>();
  const mentioned: Doc<'members'>[] = [];
  const directory = await directoryOf(ctx, me);
  for (const raw of mentionIds(text)) {
    const id = ctx.db.normalizeId('members', raw);
    const m = id ? await ctx.db.get('members', id) : null;
    // Someone hidden from a guest stays an id in the text, named to no one and told nothing (messages.ts, mentionsIn).
    if (m && m.workspaceId === issue.workspaceId && (!directory || (await directory(m)))) {
      names.set(m._id, m.name);
      // An archived agent keeps its name in the comment and is told nothing (KOB-3).
      if (!m.archivedAt) mentioned.push(m);
    }
  }
  const preview = plain(text, names);
  const told = new Set<string>();
  for (const m of mentioned) {
    told.add(m._id);
    const sessionId = m.kind === 'agent' ? await sessionFor(ctx, m._id, { issueId }) : undefined;
    if (m.kind === 'agent' && await onAgentAddressed(ctx, { agent: m, by: me, issueId, comment: text, session: sessionId })) continue;
    await notify(ctx, m._id, { workspaceId: issue.workspaceId, kind: 'mention', actorId: me._id, title: `${key} ${issue.title}`, preview, issueId }, { sessionId });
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
