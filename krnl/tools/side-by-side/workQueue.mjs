/* workQueue: putting issues in the queue, claiming, submitting, reviewing and recovering them, with the refusals, as
   hub/convex/workQueue.test.ts does. The queue has a project of its own, so issues other scripts file stay out of its
   list.

   The cases with a worker need a second and third person in the workspace, who enter with its invite code
   (rooms:createCode, rooms:enter). The core has no rooms functions yet, and a step whose answer later steps keep stops
   the whole run when it fails, so those cases are left out until rooms is ported: then set ROOMS_ON_THE_CORE. Today's
   cases that change a member's access (members:setAccess), restrict a folder (folders:setAccess), move an issue to a
   folder (folders:file) or make an attempt expire (t.run) have no step here: the first three are not on the core
   either, and no call makes the fourth. */

import { by, idOf, m, missing, NO_ISSUE, NO_PROJECT, q, signIn } from './lib.mjs';

const ROOMS_ON_THE_CORE = false;
const NO_MEMBER = missing(10009);

const configure = (issue, more = {}) => (s) => ({ issueId: s[issue], reviewerId: s.me, dependsOn: [], budgetMinutes: 5, maxAttempts: 2, ...(typeof more === 'function' ? more(s) : more) });
const list = () => q('workQueue:list', (s) => ({ projectId: s.wqp }));

/** What the run's person can do alone: they are every job's reviewer, so they never claim one. */
function alone() {
  return [
    m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Queue' }), 'wqp'),
    list(),
    q('workQueue:list', () => ({ projectId: NO_PROJECT })),
    q('workQueue:list', (s) => ({ projectId: s.wqp, extra: true })),
    m('issues:create', (s) => ({ projectId: s.wqp, title: 'Queue me' }), 'wq1', idOf),
    m('issues:create', (s) => ({ projectId: s.wqp, title: 'Started already', status: 'in_progress' }), 'wqStarted', idOf),
    // Each refusal before the job is made.
    m('workQueue:configure', configure('wq1', { budgetMinutes: 4 })),
    m('workQueue:configure', configure('wq1', { budgetMinutes: 5.5 })),
    m('workQueue:configure', configure('wq1', { budgetMinutes: 241 })),
    m('workQueue:configure', configure('wq1', { maxAttempts: 0 })),
    m('workQueue:configure', configure('wq1', { maxAttempts: 6 })),
    m('workQueue:configure', configure('wq1', (s) => ({ dependsOn: [s.i1, s.i1] }))),
    m('workQueue:configure', configure('wq1', (s) => ({ dependsOn: [s.wq1] }))),
    m('workQueue:configure', configure('wq1', (s) => ({ workerId: s.me }))),
    m('workQueue:configure', configure('wq1', { reviewerId: NO_MEMBER })),
    m('workQueue:configure', configure('wqStarted')),
    m('workQueue:configure', () => ({ issueId: NO_ISSUE, reviewerId: NO_MEMBER, dependsOn: [], budgetMinutes: 5, maxAttempts: 2 })),
    // The issue in the other workspace: its reviewer must be in that workspace.
    m('workQueue:configure', configure('far')),
    // The job, then the queue's rules on the issue it holds.
    m('workQueue:configure', configure('wq1')),
    m('workQueue:configure', configure('wq1')),
    m('issues:update', (s) => ({ issueId: s.wq1, status: 'done' })),
    m('issues:update', (s) => ({ issueId: s.wq1, assigneeId: s.me })),
    m('issues:update', (s) => ({ issueId: s.wq1, title: 'Another scope' })),
    m('issues:move', (s) => ({ issueId: s.wq1, status: 'in_progress' })),
    q('issues:get', (s) => ({ issueId: s.wq1 })),
    q('issues:activity', (s) => ({ issueId: s.wq1, paginationOpts: { cursor: null, numItems: 50 } })),
    m('workQueue:claim', (s) => ({ issueId: s.wq1, revision: 1 })),
    m('workQueue:claim', (s) => ({ issueId: s.wq1, revision: 9 })),
    m('workQueue:claim', () => ({ issueId: NO_ISSUE, revision: 1 })),
    m('workQueue:submit', (s) => ({ issueId: s.wq1, revision: 1, summary: 'Done', pullRequest: 'https://github.com/a/b/pull/1', evidenceUrl: 'https://example.com/e' })),
    m('workQueue:review', (s) => ({ issueId: s.wq1, revision: 1, accept: true, note: 'Looks right' })),
    m('workQueue:recover', (s) => ({ issueId: s.wq1, revision: 1, cancel: false, note: 'Retry' })),
    m('workQueue:recover', (s) => ({ issueId: s.wq1, revision: 1, cancel: true, note: '   ' })),
    m('workQueue:recover', (s) => ({ issueId: s.i1, revision: 1, cancel: true, note: 'Not queued' })),
    // A job that waits on another.
    m('issues:create', (s) => ({ projectId: s.wqp, title: 'Depends on it' }), 'wq2', idOf),
    m('workQueue:configure', configure('wq2', (s) => ({ dependsOn: [s.wq1], maxAttempts: 1 }))),
    list(),
    m('workQueue:recover', (s) => ({ issueId: s.wq1, revision: 1, cancel: true, note: 'Not needed' })),
    m('workQueue:recover', (s) => ({ issueId: s.wq1, revision: 2, cancel: true, note: 'Again' })),
    // Canceled work stays listed after the open jobs, and hands its issue back.
    list(),
    m('issues:update', (s) => ({ issueId: s.wq1, title: 'Rescoped', status: 'todo' })),
    q('issues:get', (s) => ({ issueId: s.wq1 })),
    q('issues:activity', (s) => ({ issueId: s.wq1, paginationOpts: { cursor: null, numItems: 50 } })),
    // Someone in no workspace.
    signIn('wqout'),
    by('wqout', list()),
    by('wqout', m('workQueue:claim', (s) => ({ issueId: s.wq2, revision: 1 }))),
    by('wqout', m('workQueue:configure', configure('wq2'))),
    by('wqout', m('workQueue:recover', (s) => ({ issueId: s.wq2, revision: 1, cancel: true, note: 'Mine now' }))),
  ];
}

const claim = (who, issue, revision) => by(who, m('workQueue:claim', (s) => ({ issueId: s[issue], revision })));
const result = (issue, revision, more = {}) => (s) => ({
  issueId: s[issue],
  revision,
  summary: 'Tests pass; human must inspect evidence.',
  pullRequest: 'https://github.com/example/repo/pull/7',
  evidenceUrl: 'https://example.com/proof/7',
  ...more,
});
const review = (issue, revision, accept, note) => m('workQueue:review', (s) => ({ issueId: s[issue], revision, accept, note }));

/** A worker and someone else join; the run's person reviews. Today's first two cases, without the race (one call at a
 *  time here) and without the attempt that expires. */
function together() {
  return [
    m('rooms:createCode', (s) => ({ workspaceId: s.ws }), 'invite', (v) => v.display),
    signIn('wqw'),
    by('wqw', m('rooms:enter', (s) => ({ code: s.invite }))),
    by('wqw', q('workspaces:get', (s) => ({ workspaceId: s.ws }), 'worker', (v) => v.me._id)),
    signIn('wqo'),
    by('wqo', m('rooms:enter', (s) => ({ code: s.invite }))),
    m('issues:create', (s) => ({ projectId: s.wqp, title: 'Implement' }), 'first', idOf),
    m('workQueue:configure', configure('first', (s) => ({ workerId: s.worker }))),
    m('issues:create', (s) => ({ projectId: s.wqp, title: 'Integrate' }), 'second', idOf),
    m('workQueue:configure', configure('second', (s) => ({ workerId: s.worker, dependsOn: [s.first] }))),
    claim('wqw', 'second', 1),
    claim('wqo', 'first', 1),
    claim('wqw', 'first', 1),
    claim('wqw', 'first', 1),
    by('wqo', m('workQueue:submit', result('first', 2))),
    by('wqw', m('workQueue:submit', result('first', 2, { evidenceUrl: 'javascript:alert(1)' }))),
    by('wqw', m('workQueue:submit', result('first', 2, { pullRequest: 'http://github.com/example/repo/pull/7' }))),
    by('wqw', m('workQueue:submit', result('first', 2, { pullRequest: 'https://github.com/example/repo/issues/7' }))),
    by('wqw', m('workQueue:submit', result('first', 2, { summary: '  ' }))),
    by('wqw', m('workQueue:submit', result('first', 2, { runId: missing(10014) }))),
    list(),
    by('wqw', m('workQueue:submit', result('first', 2))),
    by('wqw', review('first', 3, true, 'self')),
    by('wqo', review('first', 3, true, 'not assigned')),
    review('first', 3, true, '  '),
    m('issues:update', (s) => ({ issueId: s.first, status: 'done' })),
    claim('wqw', 'second', 1),
    by('wqw', list()),
    // Changes asked for, the job claimed again, and a submission from the earlier attempt refused.
    review('first', 3, false, 'Add failure coverage'),
    claim('wqw', 'first', 4),
    by('wqw', m('workQueue:submit', result('first', 2))),
    m('workQueue:recover', (s) => ({ issueId: s.first, revision: 5, cancel: false, note: 'Not expired yet' })),
    by('wqw', m('workQueue:submit', result('first', 5))),
    // Accepted: the issue is done, its scope fixed, and the job that waited on it can be claimed.
    review('first', 6, true, 'Inspected PR and evidence'),
    m('issues:update', (s) => ({ issueId: s.first, description: 'Different scope' })),
    claim('wqw', 'second', 1),
    claim('wqw', 'first', 7),
  ];
}

export default [...alone(), ...(ROOMS_ON_THE_CORE ? together() : [])];
