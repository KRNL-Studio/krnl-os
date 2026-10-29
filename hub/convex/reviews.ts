// Review rounds on an issue (KOB-125). Codex reviews ran 15 rounds on KOB-44, 10 on KOB-9 and 8 on KOB-52, about an
// hour each, and the rounds lived only in pull request descriptions and chat. Each round is recorded here: who reviewed,
// with which model, the pull request and commit, the verdict and the findings. A project limits the rounds (two by
// default: one review, one check of the fixes), and its working rules carry the limit, so an agent knows when to stop.
// Findings that do not block stay open on the issue, and a person can make one an issue of its own.
import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { assertCanAt, atLeast, fail, memberOf, permsAt, requireMember } from './lib/access';
import { addActivity } from './lib/issueActivity';
import { createIssue } from './issues';

/** What a project allows until someone sets its own: one review and one check of the fixes, and these findings block. */
export const REVIEW_DEFAULTS = {
  maxRounds: 2,
  blocking: ['data loss', 'access leaked to someone who should not have it', "one issue's work running twice"],
};
export const MAX_ROUNDS_LIMIT = 10;
const FINDINGS_MAX = 50;
const FINDING_MAX = 2000;
const BLOCKING_MAX = 10;
const BLOCKING_TEXT_MAX = 200;

export type ReviewRules = { maxRounds: number; blocking: string[] };

/** A project's review rules: its own, or the defaults. */
export async function reviewRulesOf(
  ctx: QueryCtx,
  workspaceId: Id<'workspaces'>,
  projectId: Id<'projects'>,
): Promise<ReviewRules> {
  const row = await ctx.db
    .query('workingRules')
    .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', workspaceId).eq('projectId', projectId))
    .unique();
  return row?.review ?? REVIEW_DEFAULTS;
}

/** The rules as an agent reads them, among its project's working rules. */
export const reviewRulesOut = (r: ReviewRules) => ({ max_rounds: r.maxRounds, blocking: r.blocking });

/** Review rules as they are saved: a whole number of rounds in range, and a short list of short lines. */
export function cleanReviewRules(a: { maxRounds: number; blocking: string[] }): ReviewRules {
  if (!Number.isInteger(a.maxRounds) || a.maxRounds < 1 || a.maxRounds > MAX_ROUNDS_LIMIT)
    fail('bad_request', `Allow between 1 and ${MAX_ROUNDS_LIMIT} review rounds`);
  const blocking = [...new Set(a.blocking.map((b) => b.trim()).filter(Boolean))];
  if (blocking.length > BLOCKING_MAX) fail('bad_request', `Name at most ${BLOCKING_MAX} kinds of blocking finding`);
  if (blocking.some((b) => b.length > BLOCKING_TEXT_MAX))
    fail('bad_request', `Each kind of blocking finding can be at most ${BLOCKING_TEXT_MAX} characters`);
  return { maxRounds: a.maxRounds, blocking };
}

async function keyOf(ctx: QueryCtx, issue: Doc<'issues'>) {
  const project = await ctx.db.get('projects', issue.projectId);
  return { project: project!, key: `${project!.key}-${issue.number}` };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The latest round recorded on an issue, if any. */
async function latestRound(ctx: QueryCtx, issueId: Id<'issues'>) {
  return await ctx.db
    .query('reviews')
    .withIndex('by_issueId_and_round', (q) => q.eq('issueId', issueId))
    .order('desc')
    .first();
}

export type ReviewInput = {
  reviewer: string;
  model?: string;
  verdict: 'approve' | 'changes';
  findings: { text: string; blocking: boolean }[];
  pr?: string;
  commit?: string;
};

/** Record the next review round, refused past the project's limit with the rule that set it. */
export async function addReview(ctx: MutationCtx, me: Doc<'members'>, issue: Doc<'issues'>, a: ReviewInput) {
  await assertCanAt(ctx, me, issue, 'issues', 'comment', 'issue');
  const { project, key } = await keyOf(ctx, issue);
  const rules = await reviewRulesOf(ctx, issue.workspaceId, issue.projectId);
  const latest = await latestRound(ctx, issue._id);
  const round = (latest?.round ?? 0) + 1;
  const limit = rules.maxRounds + (issue.extraRounds ?? 0);
  if (round > limit)
    fail(
      'conflict',
      `${key} has had ${plural(limit, 'review round')}, the most ${project.name} allows (${plural(rules.maxRounds, 'round')}${issue.extraRounds ? `, and ${issue.extraRounds} more a person allowed` : ''}). Stop reviewing: merge, or leave what is left as findings. A person can allow one more round on the issue's page.`,
    );
  const reviewer = a.reviewer.trim().slice(0, 100);
  if (!reviewer) fail('bad_request', 'Name the reviewer');
  if (a.findings.length > FINDINGS_MAX) fail('bad_request', `Record at most ${FINDINGS_MAX} findings in one round`);
  const findings = a.findings.map((f) => ({ text: f.text.trim().slice(0, FINDING_MAX), blocking: f.blocking }));
  if (findings.some((f) => !f.text)) fail('bad_request', 'A finding needs some text');
  const blocking = findings.filter((f) => f.blocking).length;
  if (a.verdict === 'approve' && blocking)
    fail(
      'bad_request',
      'A round that approves has no blocking findings. Record it as changes, or mark the findings as not blocking',
    );
  await ctx.db.insert('reviews', {
    workspaceId: issue.workspaceId,
    issueId: issue._id,
    round,
    reviewer,
    model: a.model?.trim().slice(0, 100) || undefined,
    verdict: a.verdict,
    pr: a.pr?.trim().slice(0, 300) || undefined,
    commit: a.commit?.trim().slice(0, 64) || undefined,
    findings,
    by: me._id,
    at: Date.now(),
  });
  await ctx.db.patch('issues', issue._id, { review: { round, blocking, verdict: a.verdict } });
  const said = a.verdict === 'approve' ? 'approved' : 'changes asked for';
  await addActivity(ctx, issue._id, {
    authorId: me._id,
    kind: 'change',
    body: `recorded review round ${round} of ${limit} by ${reviewer}${a.model ? ` (${a.model})` : ''}: ${said}, ${plural(blocking, 'blocking finding')}${findings.length > blocking ? `, ${findings.length - blocking} not blocking` : ''}`,
  });
  return { round, of: limit, blocking };
}

/** Refuses an agent marking an issue done while its latest round has blocking findings. Findings that do not block
 *  never stop it, and a person may always decide. */
export function assertNoBlockingFindings(me: Doc<'members'>, issue: Doc<'issues'>, key: string) {
  if (me.kind === 'human' || !issue.review || issue.review.blocking === 0) return;
  fail(
    'conflict',
    `${key}'s latest review round left ${plural(issue.review.blocking, 'blocking finding')}. Fix them and record a round that approves, or ask a person to mark it done.`,
  );
}

const finding = v.object({
  text: v.string(),
  blocking: v.boolean(),
  issueId: v.optional(v.id('issues')),
  issueKey: v.optional(v.string()),
});
const roundView = v.object({
  _id: v.id('reviews'),
  round: v.number(),
  reviewer: v.string(),
  model: v.optional(v.string()),
  verdict: v.union(v.literal('approve'), v.literal('changes')),
  pr: v.optional(v.string()),
  commit: v.optional(v.string()),
  findings: v.array(finding),
  at: v.number(),
});

/** Rounds of an issue, oldest first, for the issue's page and review_list. */
export async function roundsOf(ctx: QueryCtx, issueId: Id<'issues'>) {
  const rows = await ctx.db
    .query('reviews')
    .withIndex('by_issueId_and_round', (q) => q.eq('issueId', issueId))
    .take(MAX_ROUNDS_LIMIT * 4);
  const out = [];
  for (const r of rows) {
    const findings = [];
    for (const f of r.findings) {
      const made = f.issueId ? await ctx.db.get('issues', f.issueId) : null;
      findings.push({ ...f, ...(made ? { issueKey: (await keyOf(ctx, made)).key } : {}) });
    }
    out.push({
      _id: r._id,
      round: r.round,
      reviewer: r.reviewer,
      model: r.model,
      verdict: r.verdict,
      pr: r.pr,
      commit: r.commit,
      findings,
      at: r.at,
    });
  }
  return out;
}

export const list = query({
  args: { issueId: v.id('issues') },
  returns: v.union(
    v.null(),
    v.object({
      rounds: v.array(roundView),
      maxRounds: v.number(),
      extraRounds: v.number(),
      blocking: v.array(v.string()),
      canRecord: v.boolean(),
      canDecide: v.boolean(),
    }),
  ),
  handler: async (ctx, { issueId }) => {
    const issue = await ctx.db.get('issues', issueId);
    if (!issue) return null;
    const me = await memberOf(ctx, issue.workspaceId);
    if (!me) return null;
    const perms = await permsAt(ctx, me, issue);
    if (!atLeast(perms.issues, 'view')) return null;
    const rules = await reviewRulesOf(ctx, issue.workspaceId, issue.projectId);
    return {
      rounds: await roundsOf(ctx, issueId),
      maxRounds: rules.maxRounds,
      extraRounds: issue.extraRounds ?? 0,
      blocking: rules.blocking,
      canRecord: atLeast(perms.issues, 'comment'),
      canDecide: me.kind === 'human' && atLeast(perms.issues, 'edit'),
    };
  },
});

/** A person records a round they did themselves. Agents use review_add. */
export const add = mutation({
  args: {
    issueId: v.id('issues'),
    reviewer: v.optional(v.string()),
    model: v.optional(v.string()),
    verdict: v.union(v.literal('approve'), v.literal('changes')),
    findings: v.array(v.object({ text: v.string(), blocking: v.boolean() })),
    pr: v.optional(v.string()),
    commit: v.optional(v.string()),
  },
  returns: v.object({ round: v.number(), of: v.number(), blocking: v.number() }),
  handler: async (ctx, a) => {
    const issue = await ctx.db.get('issues', a.issueId);
    if (!issue) fail('not_found', 'No such issue');
    const me = await requireMember(ctx, issue.workspaceId);
    return await addReview(ctx, me, issue, { ...a, reviewer: a.reviewer ?? me.name });
  },
});

/** A person whose issue it is to decide: someone with edit access to issues there, never an agent. */
async function decider(ctx: MutationCtx, issue: Doc<'issues'>, what: string) {
  const me = await requireMember(ctx, issue.workspaceId);
  if (me.kind !== 'human') fail('forbidden', `Only a person can ${what}`);
  await assertCanAt(ctx, me, issue, 'issues', 'edit', 'issue');
  return me;
}

/** Past the limit, a person allows one more round. */
export const allowRound = mutation({
  args: { issueId: v.id('issues') },
  returns: v.number(),
  handler: async (ctx, { issueId }) => {
    const issue = await ctx.db.get('issues', issueId);
    if (!issue) fail('not_found', 'No such issue');
    const me = await decider(ctx, issue, 'allow another review round');
    const extraRounds = (issue.extraRounds ?? 0) + 1;
    await ctx.db.patch('issues', issueId, { extraRounds });
    await addActivity(ctx, issueId, { authorId: me._id, kind: 'change', body: 'allowed one more review round' });
    return extraRounds;
  },
});

/** A person makes a finding an issue of its own, in the same project and folder. */
export const promote = mutation({
  args: { reviewId: v.id('reviews'), index: v.number() },
  returns: v.object({ id: v.id('issues'), key: v.string() }),
  handler: async (ctx, { reviewId, index }) => {
    const review = await ctx.db.get('reviews', reviewId);
    const issue = review ? await ctx.db.get('issues', review.issueId) : null;
    if (!review || !issue) fail('not_found', 'No such review');
    const me = await decider(ctx, issue, 'make a finding an issue');
    const f = review.findings[index];
    if (!f) fail('not_found', 'No such finding');
    if (f.issueId) fail('conflict', 'That finding is an issue already');
    const { key } = await keyOf(ctx, issue);
    const firstLine = f.text.split('\n')[0];
    const made = await createIssue(ctx, me, {
      projectId: issue.projectId,
      folderId: issue.folderId,
      title: firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine,
      description: `From review round ${review.round} of ${key}, by ${review.reviewer}${review.model ? ` (${review.model})` : ''}${f.blocking ? '. It blocked that round.' : '.'}\n\n${f.text}`,
      status: 'backlog',
    });
    const findings = review.findings.map((x, i) => (i === index ? { ...x, issueId: made.id } : x));
    await ctx.db.patch('reviews', reviewId, { findings });
    await addActivity(ctx, issue._id, {
      authorId: me._id,
      kind: 'change',
      body: `made a finding from review round ${review.round} an issue: ${made.key}`,
    });
    return made;
  },
});
