/* archive: archiving and restoring several pages, boards, channels and projects at once, each by its own rule,
   from the app (archive:setMany) and the agent tool (archive), with what each skips and why. This script owns
   its project, pages, board, database, channel and device, and leaves them restored. Pages are read only after
   jobs(), as docs.mjs explains. */

import { agent, by, jobs, m, mayFail, missing, q, signIn } from './lib.mjs';

const NO_DOC = missing(10005);
const BOT = 'codex@archive';
const PROJECT = 'Archiving';
const setMany = (archived, targets) => m('archive:setMany', (s) => ({ workspaceId: s.ws, archived, targets: targets(s) }));
const call = (args) => agent('archive', (s) => ({ key: s.archiveKey, agent: BOT, args: args(s) }));
const page = (title, keep, more = () => ({})) =>
  m('docs:create', (s) => ({ workspaceId: s.ws, projectId: s.archiveProject, title, ...more(s) }), keep);
const all = (s) => [
  { kind: 'doc', id: s.archivePlan },
  { kind: 'board', id: s.archiveBoard },
  { kind: 'database', id: s.archiveDb },
  { kind: 'channel', id: s.archiveChannel },
];

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: PROJECT }), 'archiveProject'),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Archiving two' }), 'archiveProject2'),
  page('Plan', 'archivePlan'),
  page('Plan details', 'archiveSub', (s) => ({ parentId: s.archivePlan })),
  m('boards:create', (s) => ({ workspaceId: s.ws, projectId: s.archiveProject, name: 'Map' }), 'archiveBoard'),
  m('databases:create', (s) => ({ workspaceId: s.ws, projectId: s.archiveProject, name: 'Venues' }), 'archiveDb'),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.archiveProject, name: 'launch' }), 'archiveChannel'),
  jobs(),

  // Archiving: a database is skipped, and the page beneath one goes with it.
  setMany(true, all),
  q('docs:get', (s) => ({ docId: s.archiveSub })),
  q('channels:archived', (s) => ({ workspaceId: s.ws })),
  setMany(true, all),
  // Restoring; one not archived is said so, one gone or elsewhere is skipped.
  setMany(false, (s) => [...all(s), { kind: 'doc', id: NO_DOC }, { kind: 'channel', id: s.general2 }]),
  setMany(false, all),
  setMany(true, (s) => [{ kind: 'doc', id: s.archivePlan }, { kind: 'doc', id: s.archivePlan }]),
  setMany(false, (s) => [{ kind: 'doc', id: s.archivePlan }]),
  // Projects together, as Settings restores them.
  setMany(true, (s) => [{ kind: 'project', id: s.archiveProject }, { kind: 'project', id: s.archiveProject2 }]),
  setMany(false, (s) => [{ kind: 'project', id: s.archiveProject }, { kind: 'project', id: s.archiveProject2 }]),
  // Argument refusals.
  setMany(true, (s) => [{ kind: 'row', id: s.archivePlan }]),
  setMany(true, (s) => [{ kind: 'board', id: s.archivePlan }]),
  m('archive:setMany', (s) => ({ workspaceId: s.ws, targets: [] })),
  m('archive:setMany', (s) => ({ workspaceId: s.ws, archived: 'yes', targets: [] })),
  setMany(true, () => []),
  setMany(true, (s) => Array.from({ length: 101 }, () => ({ kind: 'doc', id: s.archivePlan }))),

  // Someone in no workspace archives nothing in it.
  signIn('out'),
  by('out', setMany(true, (s) => [{ kind: 'doc', id: s.archivePlan }])),

  // The agent tool: the same rules, a project by its name, and its own refusals.
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Archiving' }), 'archiveKey', (v) => v.key)),
  agent('checkin', (s) => ({ key: s.archiveKey, agent: BOT, args: {} })),
  call((s) => ({ targets: all(s), archived: true })),
  call((s) => ({ targets: all(s), archived: false })),
  call((s) => ({ targets: [{ kind: 'project', id: PROJECT }], archived: true })),
  call((s) => ({ targets: [{ kind: 'project', id: s.archiveProject }], archived: false })),
  call(() => ({ targets: [{ kind: 'project', id: 'Nowhere' }], archived: true })),
  call((s) => ({ targets: [{ kind: 'doc', id: s.archivePlan }] })),
  call((s) => ({ targets: [{ kind: 'doc', id: s.archivePlan }], archived: 'yes' })),
  call((s) => ({ targets: [{ kind: 'row', id: s.archivePlan }], archived: true })),
  call((s) => ({ targets: [{ kind: 'board', id: s.archivePlan }], archived: true })),
  call(() => ({ archived: true })),
  call(() => ({ targets: [], archived: true })),
  q('docs:get', (s) => ({ docId: s.archivePlan })),
];
