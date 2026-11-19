/* Agent review actions on an isolated project's issue. No run is started and nothing is claimed,
   so later check-ins have no assigned issue in this project. Every kept parent is live and made
   by the owner, and the key's pick reads keys:create's key on both sides. */
import { agent, idOf, m, mayFail } from './lib.mjs';
const call = (action, args) => agent(action, (s) => ({ key: s.reviewKey, agent: 'reviews@side', args: { id: s.agentReviewIssue, ...args } }));
export default [
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Agent reviews' }), 'reviewKey', (v) => v.key)),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Agent review rounds' }), 'agentReviewProject'),
  m('issues:create', (s) => ({ projectId: s.agentReviewProject, title: 'Agent review' }), 'agentReviewIssue', idOf),
  call('review_list', {}),
  call('review_add', {}),
  call('review_add', { verdict: 'maybe' }),
  call('review_add', { verdict: 'approve', findings: {} }),
  call('review_add', { verdict: 'approve', findings: [null] }),
  call('review_add', { verdict: 'approve', reviewer: '   ' }),
  call('review_add', { verdict: 'approve', findings: Array(51).fill({ text: 'x' }) }),
  call('review_add', { verdict: 'approve', findings: [{ text: '  ' }] }),
  call('review_add', { verdict: 'approve', findings: [{ text: 'Leaked access', blocking: true }] }),
  // Argument helpers refuse these before the core records a round.
  ...['reviewer', 'model', 'pr', 'commit'].flatMap((field) => [
    call('review_add', { verdict: 'approve', [field]: 3 }),
    call('review_add', { verdict: 'approve', [field]: 'x'.repeat(({ reviewer: 100, model: 100, pr: 300, commit: 64 })[field] + 1) }),
  ]),
  call('review_add', { reviewer: 'Sol', model: 'codex', pr: '#1', commit: 'abc', verdict: 'changes', findings: [{ text: 'Fix data loss', blocking: true }, { text: 'Name helper', blocking: false }] }),
  call('review_list', {}),
  call('review_add', { verdict: 'approve' }), call('review_list', {}),
  call('review_add', { verdict: 'approve' }), // Limit refusal.
  m('reviews:allowRound', (s) => ({ issueId: s.agentReviewIssue })),
  call('review_add', { verdict: 'approve' }), call('review_list', {}),
  call('review_add', { verdict: 'approve' }), // Extra round refusal.
  call('review_list', { id: 'NOPE-999' }), call('review_add', { id: 'NOPE-999', verdict: 'approve' }),
];
