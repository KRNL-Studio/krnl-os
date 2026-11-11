/* Review rounds on an isolated project's issue. Each kept creation is by the owner, with valid
   arguments and a live parent on both backends. Lists keep the first round only after add succeeds. */
import { by, idOf, m, missing, q, signIn } from './lib.mjs';
const list = (keep, pick) => q('reviews:list', (s) => ({ issueId: s.reviewIssue }), keep, pick);
const add = (verdict, findings = []) => m('reviews:add', (s) => ({ issueId: s.reviewIssue, reviewer: 'Sol', verdict, findings }));
export default [
  // projects:create returns its id; issues:create returns {id,key} on both sides.
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Review rounds' }), 'reviewProject'),
  m('issues:create', (s) => ({ projectId: s.reviewProject, title: 'Review this change' }), 'reviewIssue', idOf),
  list(),
  add('changes', [{ text: 'Keep the retry safe\nA second request must not lose data.', blocking: true }]),
  // Round 1 exists, so rounds[0]._id is present on both sides.
  list('reviewRound', (v) => v.rounds[0]._id),
  add('approve'), list(),
  // A project guest can read but cannot record a round or decide.
  signIn('rvr'),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws, projectId: s.reviewProject, perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } }), 'reviewRoom'),
  by('rvr', m('rooms:enter', (s) => ({ code: s.reviewRoom.display }))),
  by('rvr', list()),
  by('rvr', add('approve')),
  by('rvr', m('reviews:allowRound', (s) => ({ issueId: s.reviewIssue }))),
  by('rvr', m('reviews:promote', (s) => ({ reviewId: s.reviewRound, index: 0 }))),
  add('approve'), // The third is refused at the default limit.
  m('reviews:allowRound', (s) => ({ issueId: s.reviewIssue })), list(),
  add('approve'), list(),
  m('reviews:promote', (s) => ({ reviewId: s.reviewRound, index: 0 })), list(),
  m('reviews:promote', (s) => ({ reviewId: s.reviewRound, index: 0 })),
  m('reviews:promote', (s) => ({ reviewId: s.reviewRound, index: 1 })),
  m('reviews:promote', () => ({ reviewId: missing(10350), index: 0 })),
  m('reviews:add', () => ({ issueId: missing(10008), verdict: 'approve', findings: [] })),
  m('reviews:allowRound', () => ({ issueId: missing(10008) })),
];
