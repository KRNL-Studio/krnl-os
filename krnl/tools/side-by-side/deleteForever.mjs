/* deleteForever: what the Delete forever dialog lists for each kind, and deleting each for good: a page with
   the one beneath it, a database row, a database, a board, a channel, an issue and an archived project, one at
   a time and several at once, with every refusal the dialog and the agent tool can meet. This script owns its
   project, pages, board, database, rows, channels, issues and device, and deletes only those. It starts no
   run: a run here would be listed by runs.mjs, which runs later. The refusals in a run are removal_tests.rs's.
   Every page is deleted only after jobs(), as docs.mjs explains: docs:create schedules a seed. */

import { agent, by, jobs, m, mayFail, missing, q, signIn } from './lib.mjs';

const NO_DOC = missing(10005);
const BOT = 'codex@removal';
const PROJECT = 'Removal';
const target = (kind, keep) => (s) => ({ kind, id: s[keep] });
const goes = (kind, keep) => q('deleteForever:whatGoes', (s) => ({ target: target(kind, keep)(s) }));
const remove = (kind, keep, confirm) =>
  m('deleteForever:remove', (s) => ({ target: target(kind, keep)(s), confirm: typeof confirm === 'function' ? confirm(s) : confirm }));
const many = (targets, confirm) =>
  m('deleteForever:removeMany', (s) => ({ workspaceId: s.ws, targets: targets(s), confirm }));
const preview = (targets) => q('deleteForever:whatGoesMany', (s) => ({ workspaceId: s.ws, targets: targets(s) }));
const call = (action, args = () => ({})) => agent(action, (s) => ({ key: s.removalKey, agent: BOT, args: args(s) }));
const page = (title, keep, more = () => ({})) =>
  m('docs:create', (s) => ({ workspaceId: s.ws, projectId: s.removalProject, title, ...more(s) }), keep);

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: PROJECT }), 'removalProject'),
  page('Launch plan', 'removalPlan'),
  page('Venues', 'removalVenues', (s) => ({ parentId: s.removalPlan })),
  page('Old notes', 'removalNotes'),
  page('Second', 'removalSecond'),
  m('boards:create', (s) => ({ workspaceId: s.ws, projectId: s.removalProject, name: 'Launch map' }), 'removalBoard'),
  m('databases:create', (s) => ({ workspaceId: s.ws, projectId: s.removalProject, name: 'Suppliers' }), 'removalDb'),
  m('databases:rowsAdd', (s) => ({ databaseId: s.removalDb, batchId: 'removal-rows', rows: [{}, {}] }), 'removalRows', (v) => v.ids),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.removalProject, name: 'old-news' }), 'removalChannel'),
  m('messages:send', (s) => ({ channelId: s.removalChannel, body: 'Last words' })),
  m('issues:create', (s) => ({ projectId: s.removalProject, title: 'Book the hall' }), 'removalIssue', (v) => v),
  jobs(),

  // What the dialog lists, kind by kind, and what it says of one that cannot go.
  goes('doc', 'removalPlan'),
  goes('board', 'removalBoard'),
  goes('database', 'removalDb'),
  q('deleteForever:whatGoes', (s) => ({ target: { kind: 'row', id: s.removalRows[0] } })),
  goes('channel', 'removalChannel'),
  q('deleteForever:whatGoes', (s) => ({ target: { kind: 'issue', id: s.removalIssue.id } })),
  goes('channel', 'general'),
  goes('project', 'removalProject'),
  q('deleteForever:whatGoes', () => ({ target: { kind: 'doc', id: NO_DOC } })),
  goes('doc', 'ws'),
  q('deleteForever:whatGoes', () => ({ target: { kind: 'shelf', id: NO_DOC } })),
  q('deleteForever:whatGoes', (s) => ({ target: { kind: 'doc', id: s.removalPlan }, more: true })),

  // One at a time: the name typed as it is shown, trimmed, and each refusal before anything goes.
  remove('doc', 'removalPlan', 'Launch'),
  remove('doc', 'removalPlan', 'launch plan'),
  m('deleteForever:remove', (s) => ({ target: { kind: 'doc', id: s.removalPlan } })),
  m('deleteForever:remove', () => ({ target: { kind: 'doc', id: NO_DOC }, confirm: 'Gone' })),
  m('deleteForever:remove', (s) => ({ target: { kind: 'board', id: s.removalPlan }, confirm: 'Launch plan' })),
  remove('channel', 'general', '#general'),
  remove('channel', 'removalChannel', 'old-news'),
  remove('project', 'removalProject', PROJECT),
  m('deleteForever:remove', (s) => ({ target: { kind: 'issue', id: s.removalIssue.id }, confirm: 'Book the hall' })),
  remove('doc', 'removalPlan', ' Launch plan '),
  jobs(),
  goes('doc', 'removalPlan'),
  goes('doc', 'removalVenues'),
  m('deleteForever:remove', (s) => ({ target: { kind: 'row', id: s.removalRows[0] }, confirm: 'Untitled' })),
  remove('channel', 'removalChannel', '#old-news'),
  m('deleteForever:remove', (s) => ({ target: { kind: 'issue', id: s.removalIssue.id }, confirm: s.removalIssue.key })),
  jobs(),
  q('databases:open', (s) => ({ databaseId: s.removalDb })),
  q('workspaces:get', (s) => ({ workspaceId: s.ws })),

  // Several at once: typed as a count, one named twice counted once, and the preview of them.
  preview((s) => [{ kind: 'doc', id: s.removalNotes }, { kind: 'board', id: s.removalBoard }, { kind: 'doc', id: NO_DOC }]),
  preview((s) => [{ kind: 'doc', id: s.removalNotes }, { kind: 'doc', id: s.removalNotes }]),
  many((s) => [{ kind: 'doc', id: s.removalNotes }, { kind: 'board', id: s.removalBoard }], '3'),
  many((s) => [{ kind: 'doc', id: s.removalNotes }, { kind: 'doc', id: s.removalNotes }], '2'),
  many((s) => [{ kind: 'doc', id: s.removalNotes }, { kind: 'board', id: s.removalBoard }, { kind: 'doc', id: NO_DOC }], '3'),
  many(() => [], '0'),
  jobs(),
  preview((s) => [{ kind: 'doc', id: s.removalNotes }]),

  // Someone in no workspace learns nothing and deletes nothing.
  signIn('out'),
  by('out', goes('doc', 'removalSecond')),
  by('out', remove('doc', 'removalSecond', 'Second')),
  by('out', preview((s) => [{ kind: 'doc', id: s.removalSecond }])),
  by('out', many((s) => [{ kind: 'doc', id: s.removalSecond }], '1')),

  // The agent tool: by id, by name in a project, as several, and its own refusals.
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Removal' }), 'removalKey', (v) => v.key)),
  call('checkin'),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.removalProject, name: 'by-name' })),
  m('issues:create', (s) => ({ projectId: s.removalProject, title: 'Mistaken report' }), 'removalIssue2', (v) => v),
  call('delete_forever', (s) => ({ kind: 'doc', id: s.removalSecond, confirm: 'Sec' })),
  call('delete_forever', (s) => ({ kind: 'issue', id: s.removalSecond, confirm: 'Second' })),
  call('delete_forever', (s) => ({ kind: 'doc', id: s.removalSecond, project: PROJECT, confirm: 'Second' })),
  call('delete_forever', () => ({ kind: 'shelf', id: 'x', confirm: 'x' })),
  call('delete_forever', (s) => ({ kind: 'doc', id: s.removalSecond })),
  call('delete_forever', (s) => ({ targets: [{ kind: 'doc', id: s.removalSecond }], kind: 'doc', confirm: '1' })),
  call('delete_forever', () => ({ kind: 'channel', id: 'by-name', project: PROJECT, confirm: 'by-name' })),
  call('delete_forever', () => ({ kind: 'channel', id: 'by-name', project: PROJECT, confirm: '#by-name' })),
  call('delete_forever', (s) => ({ kind: 'issue', id: s.removalIssue2.key, confirm: s.removalIssue2.key })),
  call('delete_forever', () => ({ kind: 'issue', id: 'REM-99', confirm: 'REM-99' })),
  call('delete_forever', (s) => ({ targets: [{ kind: 'doc', id: s.removalSecond }, { kind: 'row', id: s.removalRows[1] }], confirm: '2' })),
  jobs(),

  // A project last: only once it is archived, and then everything left in it goes.
  m('projects:update', (s) => ({ projectId: s.removalProject, status: 'archived' })),
  goes('project', 'removalProject'),
  remove('project', 'removalProject', 'removal'),
  call('delete_forever', () => ({ kind: 'project', id: PROJECT, confirm: PROJECT })),
  jobs(),
  goes('project', 'removalProject'),
  goes('database', 'removalDb'),
  remove('project', 'removalProject', PROJECT),
];
