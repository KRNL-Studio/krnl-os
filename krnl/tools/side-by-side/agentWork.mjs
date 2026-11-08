/* Agent work and run calls made with this script's own key. A device is needed to start a run,
   so successes with populated runs and submitted jobs are covered by work_tests.rs. */
import { agent, idOf, m, mayFail, missing } from './lib.mjs';

const BOT = 'Work Bot';
const call = (action, args = () => ({})) =>
  agent(action, (s) => ({ key: s.agentKey, agent: BOT, args: args(s) }));
const result = (s) => ({
  id: s.workIssue, revision: 1, summary: 'Ready for review',
  pull_request: 'https://github.com/a/b/pull/1', evidence_url: 'https://example.com/evidence',
});

export default [
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Side by side work' }), 'agentKey', (v) => v.key)),
  call('checkin'),
  call('runs'),
  ...['queued', 'running', 'done', 'failed', 'cancelled'].map((status) => call('runs', () => ({ status }))),
  call('runs', () => ({ to: BOT })),
  call('runs', () => ({ to: BOT, status: 'done' })),
  call('runs', () => ({ status: 'unknown' })),
  call('runs', () => ({ to: 'Nobody here', status: 3 })),
  call('runs', () => ({ to: 3, status: 3 })),
  call('runs', () => ({ to: 'x'.repeat(20001) })),
  call('runs', () => ({ status: 3 })),
  call('runs', () => ({ status: 'x'.repeat(21) })),
  call('run_cancel', () => ({ id: 'not-a-run' })),
  call('run_cancel', (s) => ({ id: s.ws })),
  call('run_cancel', () => ({ id: missing(10014) })),

  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Agent queue' }), 'workProject'),
  m('issues:create', (s) => ({ projectId: s.workProject, title: 'No queue job' }), 'workIssue', idOf),
  call('work_queue', (s) => ({ project: s.workProject })),
  call('work_queue', () => ({ project: 'No such queue project' })),
  call('work_result', (s) => result(s)),
  call('work_result', (s) => ({ ...result(s), revision: '1' })),
  call('work_result', (s) => ({ ...result(s), revision: 1.5 })),
  call('work_result', (s) => ({ ...result(s), revision: null })),
  call('work_result', () => ({ id: 'missing', revision: 'bad' })),
  ...['summary', 'pull_request', 'evidence_url'].flatMap((field) => [
    call('work_result', (s) => ({ ...result(s), [field]: null })),
    call('work_result', (s) => ({ ...result(s), [field]: 3 })),
    call('work_result', (s) => ({ ...result(s), [field]: 'x'.repeat(field === 'summary' ? 4001 : 2001) })),
  ]),
  ...[['work_queue', 'project'], ['work_result', 'id'], ['run_cancel', 'id']].flatMap(([action, field]) => [
    call(action),
    call(action, () => ({ [field]: 3 })),
    call(action, () => ({ [field]: 'x'.repeat(20001) })),
  ]),
];
