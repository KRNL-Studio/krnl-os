/* Agent filing and session wrappers, in a project of their own.
   Stored attachment successes stay in Rust tests: filesAccess.mjs documents that the common
   upload routes are not ported. Calls below cover the attachment wrappers' input refusals.
   A board call reaches the core's explicit Unported refusal; the TS side finds no such board.
   No verified session accompanies these calls, so session_waiting is empty and session_end is null. */
import { agent, idOf, jobs, m, mayFail, missing } from './lib.mjs';

const BOT = 'Files Bot';
const call = (action, args = () => ({})) => agent(action, (s) => ({ key: s.agentKey, agent: BOT, args: args(s) }));
const items = (s) => [
  { kind: 'issue', id: s.filesIssue }, { kind: 'doc', id: s.filesDoc },
  { kind: 'channel', id: s.filesChannel }, { kind: 'database', id: s.filesDatabase },
];

export default [
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Agent files' }), 'agentKey', (v) => v.key)),
  call('checkin'),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Agent filing' }), 'filesProject'),
  m('folders:create', (s) => ({ projectId: s.filesProject, name: 'Papers' }), 'filesFolder'),
  m('docs:create', (s) => ({ workspaceId: s.ws, projectId: s.filesProject, title: 'Filing plan' }), 'filesDoc'),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.filesProject, name: 'filing' }), 'filesChannel'),
  m('issues:create', (s) => ({ projectId: s.filesProject, title: 'File the plan' }), 'filesIssue', idOf),
  m('databases:create', (s) => ({ workspaceId: s.ws, projectId: s.filesProject, name: 'Filing register' }), 'filesDatabase'),
  jobs(),
  ...['issue', 'doc', 'channel', 'database'].flatMap((kind) => [
    call('file', (s) => ({ [kind]: s[{ issue: 'filesIssue', doc: 'filesDoc', channel: 'filesChannel', database: 'filesDatabase' }[kind]], folder: 'Papers' })),
    call('file', (s) => ({ [kind]: s[{ issue: 'filesIssue', doc: 'filesDoc', channel: 'filesChannel', database: 'filesDatabase' }[kind]], folder: '' })),
  ]),
  call('file', (s) => ({ channel: '#filing', project: s.filesProject, folder: 'Papers' })),
  call('file', (s) => ({ doc: 'Filing plan', project: s.filesProject, folder: 'Papers' })),
  call('file', (s) => ({ items: items(s), folder: 'Papers' })),
  call('file', (s) => ({ items: items(s), folder: '' })),
  call('file', (s) => ({ doc: s.filesDoc })),
  call('file', () => ({ folder: '' })),
  call('file', (s) => ({ doc: s.filesDoc, database: s.filesDatabase, folder: 'Papers' })),
  call('file', (s) => ({ doc: s.filesDoc, folder: 'Absent' })),
  call('file', (s) => ({ doc: s.filesDoc, project: null, folder: '' })),
  call('file', () => ({ doc: null, folder: '' })),
  call('file', () => ({ doc: 'x'.repeat(201), folder: '' })),
  call('file', (s) => ({ doc: s.filesDoc, folder: 'x'.repeat(201) })),
  call('file', (s) => ({ items: items(s), doc: s.filesDoc, folder: '' })),
  call('file', () => ({ items: [], folder: '' })),
  call('file', () => ({ items: Array.from({ length: 101 }, () => ({ kind: 'doc', id: 'nope' })), folder: '' })),
  call('file', () => ({ items: [{}], folder: '' })),
  call('file', () => ({ items: [{ kind: 'row', id: 'nope' }], folder: '' })),
  call('file', () => ({ database: 'nope', folder: '' })),
  call('file', (s) => ({ channel: 'nope', project: s.filesProject, folder: '' })),
  call('file', (s) => ({ channel: s.general, project: s.filesProject, folder: '' })),
  call('file', (s) => ({ database: s.filesDatabase, project: s.project, folder: '' })),
  // A missing board needs no board setup, and cannot change the shared workspace.
  call('file', () => ({ board: missing(10003), folder: '' })),
  call('file', () => ({ items: [{ kind: 'board', id: missing(10003) }], folder: '' })),
  m('folders:create', (s) => ({ projectId: s.filesProject, name: 'Private papers' }), 'filesPrivate'),
  m('folders:setAccess', (s) => ({ folderId: s.filesPrivate, members: [s.me] }), 'filesPrivateShut'),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.filesProject, folderId: s.filesPrivate, name: 'private-filing' }), 'filesHidden'),
  call('file', (s) => ({ channel: s.filesHidden, project: s.filesProject, folder: '' })),
  call('file_read'),
  call('file_read', () => ({ storageId: null })),
  call('file_read', () => ({ storageId: 'nope' })),
  call('doc_file_remove', (s) => ({ id: s.filesDoc })),
  call('doc_file_remove', (s) => ({ id: s.filesDoc, storageId: null })),
  call('doc_file_remove', (s) => ({ id: s.filesDoc, storageId: 'nope' })),
  call('doc_file_remove', (s) => ({ id: s.filesDoc, storageId: missing(540) })),
  call('session_waiting'),
  call('session_end'),
];
