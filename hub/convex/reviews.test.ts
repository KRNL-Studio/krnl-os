// KOB-125: review rounds are recorded on the issue, a project limits them, and only blocking findings hold up Done.
import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const project = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'KRNL OS Build' });
  // Priya can read the project's issues and nothing more.
  const perms = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } as const;
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: project, perms });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'ROG' });
  const agent = async (action: string, args: Record<string, unknown> = {}) => {
    const r = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'claude-code@rog', action, args }),
    });
    const out = (await r.json()) as { result?: any; error?: { code: string; message: string } };
    if (out.error) throw new Error(`${out.error.code}: ${out.error.message}`);
    return out.result;
  };
  const made = await owner.mutation(api.issues.create, {
    projectId: project,
    title: 'Connect GitHub for what changed?',
  });
  const issueId = made.id;
  const read = async () => (await owner.query(api.issues.get, { issueId }))!.issue;
  const reviews = () => owner.query(api.reviews.list, { issueId });
  return { t, owner, priya, ws, project, agent, id: made.key, issueId, read, reviews };
}

const ROUND = { reviewer: 'Terra', model: 'gpt-5-codex', pr: '#187', commit: 'ed3eed9' };

test('a project allows two rounds by default; a third is refused with the rule, until a person allows one more', async () => {
  const w = await world();
  const claimed = await w.agent('issue_update', { id: w.id, claim: true });
  expect(claimed.rules.project.review).toEqual({
    max_rounds: 2,
    blocking: ['data loss', 'access leaked to someone who should not have it', "one issue's work running twice"],
  });

  expect(
    await w.agent('review_add', {
      id: w.id,
      ...ROUND,
      verdict: 'changes',
      findings: [
        { text: 'The token outlives a lost answer', blocking: true },
        { text: 'Clock skew of a few seconds is not handled', blocking: false },
      ],
    }),
  ).toMatchObject({ round: 1, of: 2, blocking: 1 });
  expect((await w.read()).review).toEqual({ round: 1, blocking: 1, verdict: 'changes' });

  const second = await w.agent('review_add', {
    id: w.id,
    ...ROUND,
    commit: 'f00ba11',
    verdict: 'approve',
    findings: [],
  });
  expect(second).toMatchObject({ round: 2, of: 2, blocking: 0, last: expect.stringMatching(/last round allowed/) });

  await expect(
    w.agent('review_add', { id: w.id, ...ROUND, verdict: 'changes', findings: [{ text: 'null for text' }] }),
  ).rejects.toThrow(
    /conflict: KOB-1 has had 2 review rounds, the most KRNL OS Build allows \(2 rounds\)\. Stop reviewing/,
  );

  // A person allows one more; an agent cannot.
  await expect(w.priya.mutation(api.reviews.allowRound, { issueId: w.issueId })).rejects.toThrow(/edit access/);
  expect(await w.owner.mutation(api.reviews.allowRound, { issueId: w.issueId })).toBe(1);
  expect(await w.agent('review_add', { id: w.id, ...ROUND, verdict: 'approve' })).toMatchObject({ round: 3, of: 3 });
  await expect(w.agent('review_add', { id: w.id, ...ROUND, verdict: 'approve' })).rejects.toThrow(
    /has had 3 review rounds, the most KRNL OS Build allows \(2 rounds, and 1 more a person allowed\)/,
  );

  const listed = await w.agent('review_list', { id: w.id });
  expect(listed).toMatchObject({ allowed: 3, rules: { max_rounds: 2 } });
  expect(listed.rounds.map((r: any) => [r.round, r.verdict, r.findings.length])).toEqual([
    [1, 'changes', 2],
    [2, 'approve', 0],
    [3, 'approve', 0],
  ]);
  expect(listed.rounds[0]).toMatchObject({ reviewer: 'Terra', model: 'gpt-5-codex', pr: '#187', commit: 'ed3eed9' });
});

test('findings that do not block never stop Done; blocking ones stop an agent until a round approves', async () => {
  const w = await world();
  await w.agent('issue_update', { id: w.id, claim: true });
  await w.agent('review_add', {
    id: w.id,
    ...ROUND,
    verdict: 'changes',
    findings: [{ text: 'Leaks the token to members', blocking: true }],
  });
  await expect(w.agent('issue_update', { id: w.id, status: 'done' })).rejects.toThrow(
    /KOB-1's latest review round left 1 blocking finding\. Fix them and record a round that approves/,
  );
  // A round that approves has no blocking findings.
  await expect(
    w.agent('review_add', {
      id: w.id,
      ...ROUND,
      verdict: 'approve',
      findings: [{ text: 'Still leaks', blocking: true }],
    }),
  ).rejects.toThrow(/A round that approves has no blocking findings/);
  await w.agent('review_add', {
    id: w.id,
    ...ROUND,
    verdict: 'approve',
    findings: [{ text: 'Name the helper better', blocking: false }],
  });
  await w.agent('issue_update', { id: w.id, status: 'done' });
  expect((await w.read()).status).toBe('done');

  // A person may always decide, blocking findings or not.
  const other = await w.owner.mutation(api.issues.create, { projectId: w.project, title: 'Second' });
  await w.owner.mutation(api.reviews.add, {
    issueId: other.id,
    verdict: 'changes',
    findings: [{ text: 'Data loss on retry', blocking: true }],
  });
  await w.owner.mutation(api.issues.update, { issueId: other.id, status: 'done' });
});

test("the limit and the blocking kinds are part of the project's working rules, which only people change", async () => {
  const w = await world();
  const before = (await w.owner.query(api.workingRules.get, { workspaceId: w.ws, projectId: w.project }))!;
  expect(before.review).toMatchObject({ maxRounds: 2, custom: false });
  await expect(
    w.priya.mutation(api.workingRules.saveReview, {
      workspaceId: w.ws,
      projectId: w.project,
      maxRounds: 5,
      blocking: [],
      expectedRevision: 0,
    }),
  ).rejects.toThrow(/Only an owner or admin/);
  await expect(
    w.owner.mutation(api.workingRules.saveReview, {
      workspaceId: w.ws,
      projectId: w.project,
      maxRounds: 0,
      blocking: [],
      expectedRevision: 0,
    }),
  ).rejects.toThrow(/between 1 and 10/);
  expect(
    await w.owner.mutation(api.workingRules.saveReview, {
      workspaceId: w.ws,
      projectId: w.project,
      maxRounds: 1,
      blocking: ['data loss', ' data loss ', 'security'],
      expectedRevision: 0,
    }),
  ).toBe(1);
  const claimed = await w.agent('issue_update', { id: w.id, claim: true });
  expect(claimed.rules.project).toEqual({ review: { max_rounds: 1, blocking: ['data loss', 'security'] } });
  await w.agent('review_add', { id: w.id, verdict: 'approve' });
  await expect(w.agent('review_add', { id: w.id, verdict: 'approve' })).rejects.toThrow(
    /has had 1 review round, the most/,
  );
});

test('a person makes a finding an issue of its own; it stays listed on the review with its key', async () => {
  const w = await world();
  await w.owner.mutation(api.reviews.add, {
    issueId: w.issueId,
    reviewer: 'Sol',
    verdict: 'approve',
    findings: [
      { text: 'Clock skew of a few seconds is not handled\nSeen with a laptop asleep overnight.', blocking: false },
    ],
  });
  const review = (await w.reviews())!.rounds[0];
  await expect(w.priya.mutation(api.reviews.promote, { reviewId: review._id, index: 0 })).rejects.toThrow(
    /edit access/,
  );
  const made = await w.owner.mutation(api.reviews.promote, { reviewId: review._id, index: 0 });
  expect(made.key).toBe('KOB-2');
  const issue = (await w.owner.query(api.issues.get, { issueId: made.id }))!.issue;
  expect(issue).toMatchObject({ title: 'Clock skew of a few seconds is not handled', status: 'backlog' });
  expect(issue.description).toMatch(/^From review round 1 of KOB-1, by Sol\./);
  expect((await w.reviews())!.rounds[0].findings[0]).toMatchObject({ issueId: made.id, issueKey: 'KOB-2' });
  await expect(w.owner.mutation(api.reviews.promote, { reviewId: review._id, index: 0 })).rejects.toThrow(
    /an issue already/,
  );
});
