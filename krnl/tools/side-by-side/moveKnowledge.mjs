/* moveKnowledge:start: own workspace, people, projects, nested/restricted folders, docs, database and
   board. Public success/refusals and jobs() settlement, then compare the moved contents and access.
   No clocks or ids are dropped beyond lib.mjs's existing naming policy. No files or runs are made.
   The 2,000-folder cap is reached by starting a moved source again: each start copies its folders
   and a top once more, so with 68 folders the 28th start fills exactly 2,000 and the 29th is refused.
   Native tests cover controlled pending/failed/cancelled/missing continuations, >200 combined batches,
   deleting/moving/movingIn refusals, missing-copy repair, depth cutoff and transaction rollback. Those
   need a batch held unfinished or controlled store state: a continuation runs by itself on each side,
   so a public call after an unfinished start would race it.
   An invisible target is unreachable for an ordinary human owner/admin (visibleProjectIds is all);
   missing/cross-workspace targets exercise the public not_found result. No local harness run claimed. */
import { by, jobs, m, missing, q, signIn } from './lib.mjs';
const own = (s) => by('mover', s);
const peer = (s) => by('mvpeer', s);
const cap = (s) => by('mvcap', s);
const start = (from = 'moveFrom', to = 'moveTo') => own(m('moveKnowledge:start', (s) => ({ projectId: s[from], to: s[to] })));
const page = (name, keep, extra = () => ({})) => own(m('docs:create', (s) => ({ workspaceId: s.moveWs, projectId: s.moveFrom, title: name, ...extra(s) }), keep));
const archive = (key) => own(m('projects:update', (s) => ({ projectId: s[key], status: 'archived' })));
const read = (key) => own(q('docs:get', (s) => ({ docId: s[key] })));
const board = JSON.stringify({ id: 'move-map', name: 'Move map', theme: 'paper', links: [], arrows: [], cards: [] });
export default [
  signIn('mover'),
  own(m('workspaces:create', () => ({ name: 'Knowledge moves' }), 'moveWs')),
  own(m('projects:create', (s) => ({ workspaceId: s.moveWs, name: 'Move source' }), 'moveFrom')),
  own(m('projects:create', (s) => ({ workspaceId: s.moveWs, name: 'Move destination' }), 'moveTo')),
  own(m('projects:create', (s) => ({ workspaceId: s.moveWs, name: 'Move archived target' }), 'moveArchived')),
  archive('moveArchived'),
  own(m('workspaces:create', () => ({ name: 'Move other workspace' }), 'moveOtherWs')),
  own(m('projects:create', (s) => ({ workspaceId: s.moveOtherWs, name: 'Other target' }), 'moveOther')),
  own(m('rooms:createCode', (s) => ({ workspaceId: s.moveWs }), 'moveCode')),
  signIn('mvpeer'), peer(m('rooms:enter', (s) => ({ code: s.moveCode.display }))),
  peer(q('workspaces:get', (s) => ({ workspaceId: s.moveWs }), 'movePeer', (v) => v.me._id)),
  signIn('mvout'),
  by('mvout', m('moveKnowledge:start', (s) => ({ projectId: s.moveFrom, to: s.moveTo }))),
  by('mvout', m('rooms:enter', (s) => ({ code: s.moveCode.display }))),
  own(m('moveKnowledge:start', (s) => ({ projectId: missing(10012), to: s.moveTo }))),
  start(),
  own(m('folders:create', (s) => ({ projectId: s.moveTo, name: 'Existing root' }), 'moveExisting')),
  own(m('folders:create', (s) => ({ projectId: s.moveFrom, name: 'HR' }), 'moveHr')),
  own(m('folders:create', (s) => ({ projectId: s.moveFrom, parentId: s.moveHr, name: 'Pay' }), 'movePay')),
  own(m('folders:setAccess', (s) => ({ folderId: s.movePay, members: [s.movePeer] }))),
  page('Move plan', 'movePlan'), page('Move child', 'moveChild', (s) => ({ parentId: s.movePlan })),
  page('Move salaries', 'moveSalary', (s) => ({ folderId: s.movePay })),
  own(m('databases:create', (s) => ({ workspaceId: s.moveWs, projectId: s.moveFrom, folderId: s.moveHr, name: 'Move people' }), 'moveDb')),
  own(m('databases:rowsAdd', (s) => ({ databaseId: s.moveDb, batchId: 'move-row', rows: [{ title: 'Stays under database' }] }))),
  own(m('boards:create', (s) => ({ workspaceId: s.moveWs, projectId: s.moveFrom, name: 'Move map', board }), 'moveBoard')),
  jobs(), archive('moveFrom'),
  peer(m('moveKnowledge:start', (s) => ({ projectId: s.moveFrom, to: s.moveTo }))),
  own(m('moveKnowledge:start', (s) => ({ projectId: s.moveFrom, to: missing(10012) }))),
  start('moveFrom', 'moveOther'), start('moveFrom', 'moveFrom'), start('moveFrom', 'moveArchived'),
  own(m('moveKnowledge:start', (s) => ({ projectId: s.moveFrom, to: s.moveTo, extra: true }))),
  own(m('moveKnowledge:start', (s) => ({ projectId: s.moveWs, to: s.moveTo }))),
  start(), jobs(),
  read('movePlan'), read('moveChild'), read('moveSalary'),
  peer(q('docs:get', (s) => ({ docId: s.moveSalary }))),
  by('mvout', q('docs:get', (s) => ({ docId: s.moveSalary }))),
  own(q('folders:contents', (s) => ({ projectId: s.moveFrom }))),
  own(q('folders:contents', (s) => ({ projectId: s.moveTo }))),
  own(q('databases:open', (s) => ({ databaseId: s.moveDb }))),
  own(q('boards:list', (s) => ({ workspaceId: s.moveWs, projectId: s.moveTo }))),
  own(m('folders:create', (s) => ({ projectId: s.moveTo, name: 'After move' }))),
  // All source knowledge is already moved; a second invocation copies its folders again, as TS does.
  start(), jobs(),
  own(q('folders:contents', (s) => ({ projectId: s.moveTo }))),
  // A source chain at MAX_DEPTH cannot fit beneath one extra folder.
  own(m('projects:create', (s) => ({ workspaceId: s.moveWs, name: 'Move deep source' }), 'moveDeep')),
  ...Array.from({ length: 20 }, (_, i) => own(m('folders:create', (s) => ({ projectId: s.moveDeep, name: `Level ${i}`, ...(i ? { parentId: s[`moveLevel${i - 1}`] } : {}) }), `moveLevel${i}`))),
  archive('moveDeep'), start('moveDeep'),
  // The folder cap (moveKnowledge.ts:52), in a workspace with no other folders.
  signIn('mvcap'),
  cap(m('workspaces:create', () => ({ name: 'Move folder cap' }), 'capWs')),
  cap(m('projects:create', (s) => ({ workspaceId: s.capWs, name: 'Cap source' }), 'capFrom')),
  cap(m('projects:create', (s) => ({ workspaceId: s.capWs, name: 'Cap target' }), 'capTo')),
  ...Array.from({ length: 68 }, (_, i) => cap(m('folders:create', (s) => ({ projectId: s.capFrom, name: `Cap ${i}` })))),
  cap(m('projects:update', (s) => ({ projectId: s.capFrom, status: 'archived' }))),
  ...Array.from({ length: 29 }, () => cap(m('moveKnowledge:start', (s) => ({ projectId: s.capFrom, to: s.capTo })))),
];
