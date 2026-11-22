import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import type { Id } from './_generated/dataModel';

async function world() {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Queue test' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Queue' });
  const invite = await owner.mutation(api.rooms.createCode, { workspaceId });
  const worker = await signIn(t, 'Worker');
  await worker.mutation(api.rooms.enter, { code: invite.display });
  const other = await signIn(t, 'Other');
  await other.mutation(api.rooms.enter, { code: invite.display });
  const members = await owner.query(api.members.list, { workspaceId });
  const reviewerId = members.find((m) => m.member.name === 'Owner')!.member._id;
  const workerId = members.find((m) => m.member.name === 'Worker')!.member._id;
  const make = async (title: string, dependsOn: Id<'issues'>[] = [], assigned = true) => {
    const issue = await owner.mutation(api.issues.create, { projectId, title });
    await owner.mutation(api.workQueue.configure, {
      issueId: issue.id,
      reviewerId,
      workerId: assigned ? workerId : undefined,
      dependsOn,
      budgetMinutes: 5,
      maxAttempts: 2,
    });
    return issue.id;
  };
  const result = (issueId: Id<'issues'>, revision = 2) => ({
    issueId,
    revision,
    summary: 'Tests pass; human must inspect evidence.',
    pullRequest: 'https://github.com/example/repo/pull/7',
    evidenceUrl: 'https://example.com/proof/7',
  });
  return { t, owner, worker, other, workspaceId, projectId, reviewerId, workerId, make, result };
}

test('dependencies unlock only after the assigned independent reviewer accepts persisted evidence', async () => {
  const { owner, worker, other, projectId, make, result } = await world();
  const first = await make('Implement');
  const second = await make('Integrate', [first]);
  await expect(worker.mutation(api.workQueue.claim, { issueId: second, revision: 1 })).rejects.toThrow(/Dependencies/);
  await worker.mutation(api.workQueue.claim, { issueId: first, revision: 1 });
  await expect(other.mutation(api.workQueue.submit, result(first))).rejects.toThrow(/current worker/);
  await worker.mutation(api.workQueue.submit, result(first));
  await expect(
    worker.mutation(api.workQueue.review, { issueId: first, revision: 3, accept: true, note: 'self' }),
  ).rejects.toThrow(/independent/);
  await expect(
    other.mutation(api.workQueue.review, { issueId: first, revision: 3, accept: true, note: 'not assigned' }),
  ).rejects.toThrow(/independent/);
  await expect(owner.mutation(api.issues.update, { issueId: first, status: 'done' })).rejects.toThrow(/Work queue/);
  await expect(owner.mutation(api.issues.move, { issueId: first, status: 'done' })).rejects.toThrow(/Work queue/);
  await expect(worker.mutation(api.workQueue.claim, { issueId: second, revision: 1 })).rejects.toThrow(/Dependencies/);
  await owner.mutation(api.workQueue.review, {
    issueId: first,
    revision: 3,
    accept: true,
    note: 'Inspected PR and evidence',
  });
  const rows = await owner.query(api.workQueue.list, { projectId });
  expect(rows.rows.find((r) => r.issue._id === first)?.issue.workQueue).toMatchObject({
    state: 'accepted',
    revision: 4,
    pullRequest: result(first).pullRequest,
    evidenceUrl: result(first).evidenceUrl,
  });
  expect(rows.rows.find((r) => r.issue._id === second)?.blocked).toBe(false);
  await worker.mutation(api.workQueue.claim, { issueId: second, revision: 1 });
  await expect(owner.mutation(api.issues.update, { issueId: first, description: 'Different scope' })).rejects.toThrow(
    /scope is fixed/,
  );
});

test('concurrent claims have exactly one winner and stale submissions cannot overwrite a retry', async () => {
  const { t, owner, worker, other, make, result } = await world();
  const id = await make('Race', [], false);
  const claims = await Promise.allSettled([
    worker.mutation(api.workQueue.claim, { issueId: id, revision: 1 }),
    other.mutation(api.workQueue.claim, { issueId: id, revision: 1 }),
  ]);
  expect(claims.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const winner = claims[0].status === 'fulfilled' ? worker : other;
  await winner.mutation(api.workQueue.submit, result(id));
  await owner.mutation(api.workQueue.review, { issueId: id, revision: 3, accept: false, note: 'Add failure coverage' });
  await winner.mutation(api.workQueue.claim, { issueId: id, revision: 4 });
  await expect(winner.mutation(api.workQueue.submit, result(id, 2))).rejects.toThrow(/changed/);
  await t.run(async (ctx) => {
    const i = (await ctx.db.get('issues', id))!;
    await ctx.db.patch('issues', id, { workQueue: { ...i.workQueue!, expiresAt: Date.now() - 1 } });
  });
  await expect(winner.mutation(api.workQueue.submit, result(id, 5))).rejects.toThrow(/expired/);
  await owner.mutation(api.workQueue.recover, {
    issueId: id,
    revision: 5,
    cancel: false,
    note: 'Worker exceeded the budget',
  });
  await expect(winner.mutation(api.workQueue.claim, { issueId: id, revision: 6 })).rejects.toThrow(/Attempt limit/);
  const issue = await owner.query(api.issues.get, { issueId: id });
  expect(issue!.issue.workQueue).toMatchObject({ attempts: 2, state: 'queued', revision: 6 });
});

test('queue operations enforce membership, folder visibility, edit rights and reviewer liveness', async () => {
  const { t, owner, worker, other, projectId, reviewerId, workerId, make } = await world();
  const id = await make('Protected');
  const view = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } as const;
  await owner.mutation(api.members.setAccess, { memberId: workerId, perms: view });
  await expect(worker.mutation(api.workQueue.claim, { issueId: id, revision: 1 })).rejects.toThrow(/edit access/);
  await owner.mutation(api.members.setAccess, { memberId: workerId, perms: { ...view, issues: 'edit' } });
  const folder = await owner.mutation(api.folders.create, { projectId, name: 'Private' });
  await owner.mutation(api.folders.setAccess, { folderId: folder, members: [] });
  const privateIssue = await owner.mutation(api.issues.create, { projectId, folderId: folder, title: 'Hidden' });
  await owner.mutation(api.workQueue.configure, {
    issueId: privateIssue.id,
    reviewerId,
    dependsOn: [],
    budgetMinutes: 5,
    maxAttempts: 1,
  });
  expect((await worker.query(api.workQueue.list, { projectId })).rows.map((r) => r.issue.title)).toEqual(['Protected']);
  await expect(worker.mutation(api.workQueue.claim, { issueId: privateIssue.id, revision: 1 })).rejects.toThrow(
    /No such issue/,
  );
  const foreignWs = await other.mutation(api.workspaces.create, { name: 'Other' });
  const foreignProject = await other.mutation(api.projects.create, { workspaceId: foreignWs, name: 'Other' });
  expect((await owner.query(api.workQueue.list, { projectId: foreignProject })).rows).toEqual([]);
  const unqueued = await owner.mutation(api.issues.create, { projectId, title: 'No cycle' });
  await expect(
    owner.mutation(api.workQueue.configure, {
      issueId: unqueued.id,
      reviewerId,
      dependsOn: [unqueued.id],
      budgetMinutes: 5,
      maxAttempts: 1,
    }),
  ).rejects.toThrow(/already be queued/);
  await expect(
    owner.mutation(api.workQueue.configure, {
      issueId: unqueued.id,
      reviewerId,
      workerId: reviewerId,
      dependsOn: [],
      budgetMinutes: 5,
      maxAttempts: 1,
    }),
  ).rejects.toThrow(/different/);
  await expect(
    owner.mutation(api.workQueue.configure, {
      issueId: unqueued.id,
      reviewerId,
      dependsOn: [privateIssue.id],
      budgetMinutes: 5,
      maxAttempts: 1,
    }),
  ).rejects.toThrow(/same project and folder/);
  await t.run((ctx) => ctx.db.patch('members', reviewerId, { removed: true }));
  await expect(worker.mutation(api.workQueue.claim, { issueId: id, revision: 1 })).rejects.toThrow(
    /active human reviewer/,
  );
});

test('real agent API claims and submits without gaining review authority or bypassing queue rules', async () => {
  const { t, owner, workspaceId, projectId, reviewerId, make } = await world();
  const key = await owner.mutation(api.keys.create, { workspaceId, label: 'Synthetic device' });
  const call = async (action: string, args: Record<string, unknown> = {}, bearer = key.key) => {
    const response = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'worker@test', action, args }),
    });
    const body = (await response.json()) as { result?: unknown; error?: { message: string } };
    if (body.error) throw new Error(body.error.message);
    return body.result;
  };
  await call('checkin');
  await call('runner_poll', { device: 'synthetic', agents: ['worker@test'], sealed: true, levels: true });
  const member = (await owner.query(api.members.list, { workspaceId })).find(
    (m) => m.member.name === 'worker@test',
  )!.member;
  const issue = await owner.mutation(api.issues.create, { projectId, title: 'Agent job' });
  await owner.mutation(api.workQueue.configure, {
    issueId: issue.id,
    reviewerId,
    workerId: member._id,
    dependsOn: [],
    budgetMinutes: 5,
    maxAttempts: 1,
  });
  expect(
    await t.run((ctx) =>
      ctx.db
        .query('runs')
        .withIndex('by_issueId', (q) => q.eq('issueId', issue.id))
        .take(2),
    ),
  ).toEqual([]);
  const runId = await owner.action(api.runs.start, {
    agentId: member._id,
    issueId: issue.id,
    projectId,
    prompt: 'Implement the bounded queue job and submit evidence for review',
  });
  const run = (await call('run_claim', { id: runId, device: 'synthetic', runner: 'queue-test', hold: true, levels: true })) as {
    won: boolean;
    token: string;
  };
  expect(run.won).toBe(true);
  await expect(call('issue_update', { id: issue.id, claim: true, revision: 2 }, run.token)).rejects.toThrow(/job changed/);
  expect((await owner.query(api.issues.get, { issueId: issue.id }))!.issue.workQueue).toMatchObject({
    attempts: 0, revision: 1,
  });
  await call('issue_update', { id: issue.id, claim: true }, run.token);
  const list = (await call('work_queue', { project: projectId })) as {
    rows: { issue: { workQueue: { revision: number } } }[];
  };
  expect(list.rows[0].issue.workQueue.revision).toBe(2);
  await expect(call('issue_update', { id: issue.id, status: 'done' })).rejects.toThrow(/Work queue/);
  await expect(
    call('work_result', {
      id: issue.id,
      revision: 2,
      summary: 'done',
      pull_request: 'https://github.com/a/b/pull/1',
      evidence_url: 'javascript:alert(1)',
    }),
  ).rejects.toThrow(/HTTPS/);
  await call(
    'work_result',
    {
      id: issue.id,
      revision: 2,
      summary: 'Passed synthetic checks',
      pull_request: 'https://github.com/a/b/pull/1',
      evidence_url: 'https://example.com/evidence',
    },
    run.token,
  );
  expect((await owner.query(api.issues.get, { issueId: issue.id }))!.issue.workQueue!.runId).toBe(runId);
  await expect(call('work_review', { id: issue.id, accept: true })).rejects.toThrow(/Unknown action/);
  await owner.mutation(api.workQueue.review, {
    issueId: issue.id,
    revision: 3,
    accept: true,
    note: 'Independently inspected',
  });
  expect((await owner.query(api.issues.get, { issueId: issue.id }))!.issue.status).toBe('done');
  await call('run_update', { id: runId, status: 'done', exit: 0 });
  const dependency = await make('Unreviewed dependency');
  const blocked = await owner.mutation(api.issues.create, { projectId, title: 'Blocked agent job' });
  await owner.mutation(api.workQueue.configure, {
    issueId: blocked.id,
    reviewerId,
    workerId: member._id,
    dependsOn: [dependency],
    budgetMinutes: 5,
    maxAttempts: 1,
  });
  await expect(call('issue_update', { id: blocked.id, claim: true, take_over: true })).rejects.toThrow(/Dependencies/);
});

test('only open jobs use capacity, even in a project with more than a thousand issues', async () => {
  const { t, owner, projectId, reviewerId, make } = await world();
  const seed = await owner.mutation(api.issues.create, { projectId, title: 'Seed' });
  const copies = (n: number, from: number, state?: 'queued' | 'accepted') =>
    t.run(async (ctx) => {
      const { _id, _creationTime, ...base } = (await ctx.db.get('issues', seed.id))!;
      const workQueue = state && {
        dependsOn: [],
        reviewerId,
        budgetMinutes: 5,
        maxAttempts: 1,
        attempts: 0,
        revision: 1,
        state,
      };
      const ids = [];
      for (let i = 0; i < n; i++) ids.push(await ctx.db.insert('issues', { ...base, number: from + i, workQueue }));
      return ids;
    });
  await copies(1000, 10_000);
  await copies(150, 20_000, 'accepted');
  await make('Still queues');
  const queued = await copies(98, 30_000, 'queued');
  await make('Hundredth open job');
  await expect(make('One too many')).rejects.toThrow(/100 open queue jobs/);
  await owner.mutation(api.workQueue.recover, { issueId: queued[0], revision: 1, cancel: true, note: 'Out of scope' });
  await make('Room again');
  const list = await owner.query(api.workQueue.list, { projectId });
  expect(list.rows).toHaveLength(100);
  expect(list.rows.every((r) => ['queued', 'working', 'in_review'].includes(r.issue.workQueue!.state))).toBe(true);
  expect(list.truncated).toBe(true);
});

test('open queue work stays in its folder, and canceled work hands the issue back', async () => {
  const { owner, projectId, make } = await world();
  const folder = await owner.mutation(api.folders.create, { projectId, name: 'Elsewhere' });
  const first = await make('Dependency');
  const second = await make('Dependent', [first]);
  await expect(owner.mutation(api.folders.file, { kind: 'issue', id: second, folderId: folder })).rejects.toThrow(
    /open Work queue jobs/,
  );
  await owner.mutation(api.workQueue.recover, { issueId: first, revision: 1, cancel: true, note: 'Not needed' });
  // The canceled dependency still anchors the open job that names it.
  await expect(owner.mutation(api.folders.file, { kind: 'issue', id: first, folderId: folder })).rejects.toThrow(
    /open Work queue jobs/,
  );
  await owner.mutation(api.workQueue.recover, { issueId: second, revision: 1, cancel: true, note: 'Blocked for good' });
  await owner.mutation(api.folders.file, { kind: 'issue', id: second, folderId: folder });
  await owner.mutation(api.issues.update, { issueId: second, title: 'Rescoped', status: 'todo' });
  expect((await owner.query(api.issues.get, { issueId: second }))!.issue).toMatchObject({
    title: 'Rescoped',
    status: 'todo',
    folderId: folder,
  });
});
