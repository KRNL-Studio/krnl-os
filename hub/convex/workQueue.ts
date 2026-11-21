import { v } from 'convex/values';
import { projectIssueFamily } from './lib/subIssues';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import schema from './schema';
import { access, assertCanAt, atLeast, fail, memberOf, requireMember } from './lib/access';
import { takeVisible } from './lib/scan';
import { addActivity } from './lib/issueActivity';
import { updateIssue } from './issues';
import { notify } from './lib/notify';
import { OPEN_JOB_STATES } from './lib/workQueueState';

// A bounded view of existing issues. It does not start or schedule runners.
const JOBS = 100;
const SCAN = 1000;
// Open work first, then the most recently closed.
const LISTED = [...OPEN_JOB_STATES, 'accepted', 'canceled'] as const;
type Ctx = QueryCtx | MutationCtx;
type Job = NonNullable<Doc<'issues'>['workQueue']>;
type JobState = Job['state'];

const jobsIn = (ctx: Ctx, projectId: Id<'projects'>, state: JobState) =>
  ctx.db
    .query('issues')
    .withIndex('by_projectId_and_queueState', (q) => q.eq('projectId', projectId).eq('workQueue.state', state));

async function issueFor(ctx: Ctx, me: Doc<'members'>, id: Id<'issues'>, edit = true) {
  const issue = await ctx.db.get('issues', id);
  if (!issue || issue.workspaceId !== me.workspaceId) fail('not_found', 'No such issue');
  await assertCanAt(ctx, me, issue, 'issues', edit ? 'edit' : 'view', 'issue');
  return issue;
}
function human(me: Doc<'members'>) {
  if (me.kind !== 'human') fail('forbidden', 'A person must configure and review the work queue');
}
function jobOf(issue: Doc<'issues'>, revision?: number) {
  const job = issue.workQueue;
  if (!job) fail('bad_request', 'This issue is not in the work queue');
  if (revision !== undefined && revision !== job.revision)
    fail('conflict', 'The job changed. Refresh before trying again');
  return job;
}
async function participant(ctx: Ctx, issue: Doc<'issues'>, id: Id<'members'>, reviewer = false) {
  const member = await ctx.db.get('members', id);
  if (!member || member.removed || member.workspaceId !== issue.workspaceId || (reviewer && member.kind !== 'human'))
    fail('bad_request', reviewer ? 'Choose an active human reviewer' : 'Choose an active worker');
  await assertCanAt(ctx, member, issue, 'issues', 'edit', 'issue');
  return member;
}
async function blocked(ctx: Ctx, me: Doc<'members'>, issue: Doc<'issues'>, job: Job) {
  for (const id of job.dependsOn) {
    const dependency = await ctx.db.get('issues', id);
    // Removed dependencies and revoked access fail closed without exposing titles.
    if (
      !dependency ||
      dependency.projectId !== issue.projectId ||
      dependency.folderId !== issue.folderId ||
      !(await access(ctx, me).can(dependency, 'issues', 'view')) ||
      dependency.workQueue?.state !== 'accepted'
    )
      return true;
  }
  return false;
}
async function activity(ctx: MutationCtx, me: Doc<'members'>, issue: Doc<'issues'>, body: string) {
  await addActivity(ctx, issue._id, { authorId: me._id, kind: 'change', body });
}

export async function listWork(ctx: Ctx, me: Doc<'members'>, projectId: Id<'projects'>) {
  const project = await ctx.db.get('projects', projectId);
  if (
    !project ||
    project.workspaceId !== me.workspaceId ||
    !atLeast((await access(ctx, me).perms(projectId)).issues, 'view')
  )
    return { rows: [], truncated: false };
  const visible: Doc<'issues'>[] = [];
  let truncated = false;
  for (const state of LISTED) {
    const closed = state === 'accepted' || state === 'canceled';
    const found = await takeVisible(
      jobsIn(ctx, projectId, state).order(closed ? 'desc' : 'asc'),
      JOBS - visible.length,
      (issue) => access(ctx, me).can(issue, 'issues', 'view'),
      SCAN,
    );
    visible.push(...found.rows);
    if (found.truncated) {
      truncated = true;
      break;
    }
  }
  const rows = [];
  for (const issue of visible) {
    const job = issue.workQueue!;
    const owner = issue.assigneeId ? await ctx.db.get('members', issue.assigneeId) : null;
    const reviewer = await ctx.db.get('members', job.reviewerId);
    rows.push({
      issue: await projectIssueFamily(ctx, access(ctx, me), issue),
      key: `${project.key}-${issue.number}`,
      owner: owner?.name ?? 'Unassigned',
      reviewer: reviewer?.name ?? 'Reviewer unavailable',
      blocked: await blocked(ctx, me, issue, job),
    });
  }
  return { rows, truncated };
}
export const list = query({
  args: { projectId: v.id('projects') },
  returns: v.object({
    rows: v.array(
      v.object({
        issue: schema.doc('issues'),
        key: v.string(),
        owner: v.string(),
        reviewer: v.string(),
        blocked: v.boolean(),
      }),
    ),
    truncated: v.boolean(),
  }),
  handler: async (ctx, { projectId }) => {
    const project = await ctx.db.get('projects', projectId);
    const me = project ? await memberOf(ctx, project.workspaceId) : null;
    return me ? listWork(ctx, me, projectId) : { rows: [], truncated: false };
  },
});

export const configure = mutation({
  args: {
    issueId: v.id('issues'),
    reviewerId: v.id('members'),
    workerId: v.optional(v.id('members')),
    dependsOn: v.array(v.id('issues')),
    budgetMinutes: v.number(),
    maxAttempts: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const issue = await ctx.db.get('issues', a.issueId);
    if (!issue) fail('not_found', 'No such issue');
    const me = await requireMember(ctx, issue.workspaceId);
    human(me);
    await issueFor(ctx, me, issue._id);
    if (issue.workQueue || !['todo', 'backlog'].includes(issue.status))
      fail('conflict', 'Only an unstarted issue can join the queue, once');
    if (!Number.isInteger(a.budgetMinutes) || a.budgetMinutes < 5 || a.budgetMinutes > 240)
      fail('bad_request', 'Time budget must be 5 to 240 whole minutes');
    if (!Number.isInteger(a.maxAttempts) || a.maxAttempts < 1 || a.maxAttempts > 5)
      fail('bad_request', 'Attempt limit must be 1 to 5');
    if (a.dependsOn.length > 10 || new Set(a.dependsOn).size !== a.dependsOn.length)
      fail('bad_request', 'Choose at most 10 distinct dependencies');
    // Only open jobs use capacity. Closed jobs stay listed but never block new work.
    let open = 0;
    for (const state of OPEN_JOB_STATES) {
      open += (await jobsIn(ctx, issue.projectId, state).take(JOBS - open + 1)).length;
      if (open >= JOBS)
        fail('bad_request', `This project already has ${JOBS} open queue jobs. Finish or cancel one first`);
    }
    await participant(ctx, issue, a.reviewerId, true);
    const workerId = a.workerId ?? issue.assigneeId;
    if (workerId) await participant(ctx, issue, workerId);
    if (workerId === a.reviewerId) fail('bad_request', 'Worker and reviewer must be different people');
    // Dependencies already exist in the queue. Immutable edges cannot form cycles.
    for (const id of a.dependsOn) {
      const dependency = await issueFor(ctx, me, id, false);
      if (!dependency.workQueue || dependency.projectId !== issue.projectId || dependency.folderId !== issue.folderId)
        fail('bad_request', 'Dependencies must already be queued in the same project and folder');
    }
    await ctx.db.patch('issues', issue._id, {
      workQueue: {
        dependsOn: a.dependsOn,
        reviewerId: a.reviewerId,
        budgetMinutes: a.budgetMinutes,
        maxAttempts: a.maxAttempts,
        attempts: 0,
        revision: 1,
        state: 'queued',
      },
    });
    await updateIssue(ctx, me, issue._id, { status: 'todo', assigneeId: workerId ?? null }, true);
    await activity(
      ctx,
      me,
      issue,
      `added to the work queue: ${a.budgetMinutes} minutes per attempt, at most ${a.maxAttempts} attempts`,
    );
    return null;
  },
});

export async function claimWork(ctx: MutationCtx, me: Doc<'members'>, issueId: Id<'issues'>, revision?: number) {
  const issue = await issueFor(ctx, me, issueId);
  const job = jobOf(issue, revision);
  if (job.state !== 'queued') fail('conflict', 'This job is already claimed or awaiting review');
  if (issue.assigneeId && issue.assigneeId !== me._id) fail('conflict', 'This job belongs to another worker');
  if (job.reviewerId === me._id) fail('forbidden', 'The reviewer cannot implement this job');
  if (job.attempts >= job.maxAttempts)
    fail('conflict', 'Attempt limit reached. A person must cancel this job and scope a new issue');
  await participant(ctx, issue, job.reviewerId, true);
  if (await blocked(ctx, me, issue, job)) fail('conflict', 'Dependencies must pass independent review first');
  const expiresAt = Date.now() + job.budgetMinutes * 60_000;
  await updateIssue(ctx, me, issueId, { assigneeId: me._id, status: 'in_progress' }, true);
  await ctx.db.patch('issues', issueId, {
    workQueue: {
      ...job,
      state: 'working',
      revision: job.revision + 1,
      attempts: job.attempts + 1,
      claimedBy: me._id,
      expiresAt,
      summary: undefined,
      pullRequest: undefined,
      evidenceUrl: undefined,
      runId: undefined,
      reviewNote: undefined,
      reviewedAt: undefined,
    },
  });
  await activity(
    ctx,
    me,
    issue,
    `claimed work queue attempt ${job.attempts + 1}; budget ends ${new Date(expiresAt).toISOString()}`,
  );
  return { revision: job.revision + 1, expiresAt };
}
export const claim = mutation({
  args: { issueId: v.id('issues'), revision: v.number() },
  returns: v.object({ revision: v.number(), expiresAt: v.number() }),
  handler: async (ctx, a) => {
    const issue = await ctx.db.get('issues', a.issueId);
    if (!issue) fail('not_found', 'No such issue');
    return claimWork(ctx, await requireMember(ctx, issue.workspaceId), a.issueId, a.revision);
  },
});

function https(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail('bad_request', 'Use a valid HTTPS evidence link');
  }
  if (raw.length > 2000 || url.protocol !== 'https:' || url.username || url.password)
    fail('bad_request', 'Use a valid HTTPS evidence link');
  return url.href;
}
export async function submitWork(
  ctx: MutationCtx,
  me: Doc<'members'>,
  a: {
    issueId: Id<'issues'>;
    revision: number;
    summary: string;
    pullRequest: string;
    evidenceUrl: string;
    runId?: Id<'runs'>;
  },
) {
  const issue = await issueFor(ctx, me, a.issueId);
  const job = jobOf(issue, a.revision);
  if (job.state !== 'working' || job.claimedBy !== me._id || issue.assigneeId !== me._id)
    fail('forbidden', 'Only the current worker can submit this result');
  if (!job.expiresAt || job.expiresAt <= Date.now())
    fail('conflict', 'This attempt has expired. Ask a person to recover the job');
  const summary = a.summary.trim();
  if (!summary || summary.length > 4000) fail('bad_request', 'Give a result summary of at most 4,000 characters');
  const pullRequest = https(a.pullRequest);
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/[1-9]\d*$/.test(pullRequest))
    fail('bad_request', 'Use a GitHub pull request link');
  const evidenceUrl = https(a.evidenceUrl);
  if (a.runId) {
    const run = await ctx.db.get('runs', a.runId);
    if (!run || run.workspaceId !== issue.workspaceId || run.issueId !== issue._id || run.agentId !== me._id)
      fail('bad_request', 'The run must belong to this worker and issue');
  }
  await updateIssue(ctx, me, issue._id, { status: 'in_review' }, true);
  await ctx.db.patch('issues', issue._id, {
    workQueue: {
      ...job,
      state: 'in_review',
      revision: job.revision + 1,
      summary,
      pullRequest,
      evidenceUrl,
      runId: a.runId,
    },
  });
  await activity(
    ctx,
    me,
    issue,
    `submitted for independent review: ${summary}\nPR: ${pullRequest}\nEvidence: ${evidenceUrl}`,
  );
  const project = (await ctx.db.get('projects', issue.projectId))!;
  await notify(ctx, job.reviewerId, {
    workspaceId: issue.workspaceId,
    kind: 'comment',
    actorId: me._id,
    title: `${project.key}-${issue.number} ready for review`,
    preview: summary.slice(0, 300),
    issueId: issue._id,
  });
  return null;
}
export const submit = mutation({
  args: {
    issueId: v.id('issues'),
    revision: v.number(),
    summary: v.string(),
    pullRequest: v.string(),
    evidenceUrl: v.string(),
    runId: v.optional(v.id('runs')),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const issue = await ctx.db.get('issues', a.issueId);
    if (!issue) fail('not_found', 'No such issue');
    return submitWork(ctx, await requireMember(ctx, issue.workspaceId), a);
  },
});

export const review = mutation({
  args: { issueId: v.id('issues'), revision: v.number(), accept: v.boolean(), note: v.string() },
  returns: v.null(),
  handler: async (ctx, a) => {
    const issue = await ctx.db.get('issues', a.issueId);
    if (!issue) fail('not_found', 'No such issue');
    const me = await requireMember(ctx, issue.workspaceId);
    human(me);
    await issueFor(ctx, me, issue._id);
    const job = jobOf(issue, a.revision);
    if (job.state !== 'in_review' || me._id !== job.reviewerId || me._id === job.claimedBy)
      fail('forbidden', 'Only the independent assigned reviewer can review this result');
    const note = a.note.trim();
    if (!note || note.length > 2000) fail('bad_request', 'Give a review note of at most 2,000 characters');
    if (a.accept && (await blocked(ctx, me, issue, job))) fail('conflict', 'Dependencies no longer pass review');
    await updateIssue(ctx, me, issue._id, { status: a.accept ? 'done' : 'todo' }, true);
    await ctx.db.patch('issues', issue._id, {
      workQueue: {
        ...job,
        state: a.accept ? 'accepted' : 'queued',
        revision: job.revision + 1,
        reviewedAt: Date.now(),
        reviewNote: note,
      },
    });
    await activity(ctx, me, issue, `${a.accept ? 'accepted the result' : 'requested changes'}: ${note}`);
    return null;
  },
});

export const recover = mutation({
  args: { issueId: v.id('issues'), revision: v.number(), cancel: v.boolean(), note: v.string() },
  returns: v.null(),
  handler: async (ctx, a) => {
    const issue = await ctx.db.get('issues', a.issueId);
    if (!issue) fail('not_found', 'No such issue');
    const me = await requireMember(ctx, issue.workspaceId);
    human(me);
    await issueFor(ctx, me, issue._id);
    const job = jobOf(issue, a.revision);
    if (job.state === 'accepted' || job.state === 'canceled') fail('conflict', 'This job is closed');
    if (!a.cancel && (job.state !== 'working' || !job.expiresAt || job.expiresAt > Date.now()))
      fail('conflict', 'Only an expired attempt can be recovered');
    const note = a.note.trim();
    if (!note || note.length > 2000) fail('bad_request', 'Give a recovery note of at most 2,000 characters');
    await updateIssue(ctx, me, issue._id, { status: a.cancel ? 'canceled' : 'todo' }, true);
    await ctx.db.patch('issues', issue._id, {
      workQueue: { ...job, state: a.cancel ? 'canceled' : 'queued', revision: job.revision + 1, reviewNote: note },
    });
    await activity(
      ctx,
      me,
      issue,
      `${a.cancel ? 'canceled the work queue job' : 'recovered the expired attempt'}: ${note}`,
    );
    return null;
  },
});
