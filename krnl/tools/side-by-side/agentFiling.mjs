/* Agent issue filing and checklist ticks. This script owns its project, folders and key.
   Triage stays off. Audit parents and refusals inside a run are covered in filing_tests.rs.
   Every issue_add supplies source so the two clocks never enter a generated title. */

import { agent, m, mayFail, q } from './lib.mjs';

const BOT = 'Filing Bot';
const call = (action, args = () => ({}), keep, pick) =>
  agent(action, (s) => ({ key: s.filingKey, agent: BOT, args: args(s) }), keep, pick);
const add = (args, keep) => call('issue_add', (s) => ({ source: 'Filing replay', ...args(s) }), keep, (v) => v.result[0]);
const badAdd = (extra) => add((s) => ({ project: s.filingProject, title: 'Refused entry', ...extra }));
const check = (extra) => call('issue_check', (s) => ({ id: s.filingOne.key, ...extra }));

export default [
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Filing replay' }), 'filingKey', (v) => v.key)),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Agent filing replay' }), 'filingProject'),
  m('folders:create', (s) => ({ projectId: s.filingProject, name: 'Open' }), 'filingFolder'),
  m('folders:create', (s) => ({ projectId: s.filingProject, name: 'Private' }), 'filingPrivate'),
  m('folders:setAccess', (s) => ({ folderId: s.filingPrivate, members: [s.me] }), 'filingPrivateShut'),
  add((s) => ({ project: s.filingProject, title: 'Release checklist', folder: s.filingFolder,
    description: 'Done when:\n- Ship the package\n- Publish release notes', status: 'backlog', priority: 2, labels: ['release'], due: '2030-01-02' }), 'filingOne'),
  add((s) => ({ project: s.filingProject, issues: [{ title: 'Database migration' }, { title: 'Keyboard shortcuts' }] })),
  add((s) => ({ project: s.filingProject, issues: [{ title: 'Never filed' }, { title: 'Bad priority', priority: 9 }] })),
  // Listing after the refusal proves the first entry was not filed.
  call('issues', (s) => ({ project: s.filingProject })),
  badAdd({ title: 'Release checklist' }),
  badAdd({ title: 'Release checklist', not_duplicate: true }),
  add((s) => ({ project: s.filingProject, title: 'Signing certificate', parent: s.filingOne.key }), 'filingChild'),
  call('issue', (s) => ({ id: s.filingOne.key })),
  call('issue', (s) => ({ id: s.filingChild.key })),
  add((s) => ({ project: s.filingProject, title: 'No checklist here' }), 'filingPlain'),
  m('issues:create', (s) => ({ projectId: s.filingProject, title: 'Private checklist', folderId: s.filingPrivate,
    description: 'Done when:\n- Keep it private' }), 'filingSecret'),
  add((s) => ({ project: s.filingProject, title: 'Secret checklist', folder: s.filingPrivate })),
  add(() => ({ project: 'Agent filing created', create_project: true, title: 'Explicit project creation' })),
  add(() => ({})),
  add((s) => ({ project: s.filingProject })),
  badAdd({ title: ' ' }),
  badAdd({ issues: Array.from({ length: 51 }, (_, n) => ({ title: `Step ${n}` })) }),
  ...[null, [], 5].map((item) => badAdd({ issues: [item] })),
  badAdd({ issues: [{ title: 'Misspelt', titel: 'Wrong field' }] }),
  badAdd({ project: 'Project that does not exist' }),
  badAdd({ project: 5 }),
  badAdd({ project: 'x'.repeat(20001) }),
  badAdd({ create_project: 'yes' }),
  badAdd({ folder: 5 }),
  badAdd({ folder: 'x'.repeat(201) }),
  badAdd({ folder: 'Missing folder' }),
  badAdd({ assignee: 5 }),
  badAdd({ assignee: 'Nobody here' }),
  badAdd({ parent: null }),
  badAdd({ parent: 5 }),
  badAdd({ parent: 'x'.repeat(201) }),
  badAdd({ parent: 'NOPE-999' }),
  badAdd({ title: 5 }),
  badAdd({ title: 'x'.repeat(301) }),
  badAdd({ description: 5 }),
  badAdd({ description: 'x'.repeat(20001) }),
  badAdd({ status: 'blocked' }),
  badAdd({ priority: 9 }),
  badAdd({ labels: [{}] }),
  badAdd({ labels: ['x'.repeat(31)] }),
  badAdd({ labels: Array.from({ length: 11 }, (_, n) => `label${n}`) }),
  badAdd({ due: 5 }),
  badAdd({ due: '2030-02-30' }),
  badAdd({ due: 'x'.repeat(11) }),
  badAdd({ not_duplicate: 'yes' }),
  badAdd({ source: 5 }),
  badAdd({ source: 'x'.repeat(101) }),
  // A duplicate caught after an earlier write must roll the whole batch back too.
  add((s) => ({ project: s.filingProject, issues: [{ title: 'Presence cursors on boards' }, { title: 'Boards presence cursors' }] })),
  call('issues', (s) => ({ project: s.filingProject })),
  check({ item: 1, ref: '#214' }),
  check({ item: ' PUBLISH\t release  NOTES ' }),
  check({ item: 1, done: false }),
  call('issue', (s) => ({ id: s.filingOne.key })),
  call('issue_check'),
  check({ id: 'NOPE-999', item: 1 }),
  call('issue_check', (s) => ({ id: s.filingSecret.key, item: 1 })),
  ...[null, true, 1.5, '', ' '].map((item) => check({ item })),
  // Bad item precedes the empty list check; a valid item reaches the latter.
  call('issue_check', (s) => ({ id: s.filingPlain.key })),
  call('issue_check', (s) => ({ id: s.filingPlain.key, item: 1 })),
  ...[0, 3, 'No such item'].map((item) => check({ item })),
  check({ item: 1, done: 'yes' }),
  check({ item: 1, done: null }),
  check({ item: 1, ref: 5 }),
  check({ item: 1, ref: 'x'.repeat(301) }),
  q('issues:list', (s) => ({ projectId: s.filingProject })),
];
