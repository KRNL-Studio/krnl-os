/* exports.ts: all five public queries on an export-only person's own workspace and fixtures.
   Plans, stable raw/empty pages, personal scope, role changes, missing files and deterministic
   refusals are compared. Signed URLs are ephemeral and cannot be compared; real authorised
   app/credential downloads are covered in scoped Rust tests. Non-empty Markdown contains clock
   stamps and id suffixes, and export cursors embed clocks and ids which lib.mjs does not normalise.
   Those pagination/layout/size cases are Rust assertions, without changing the shared normaliser.
   No run, sleep, job wait or shared fixture is added. */
import { by, m, missing, q, signIn } from './lib.mjs';
const own = (step) => by('xp', step);
const at = (more = () => ({})) => (s) => ({ workspaceId: s.exportsWs, ...more(s) });
const tables = ['apiKeys', 'roomCodes', 'grants', 'members', 'projects', 'folders', 'channels',
  'messages', 'issues', 'issueDescriptions', 'issueActivity', 'issueMedia', 'reviews', 'issueMoves',
  'retiredKeys', 'sites', 'pins', 'githubInstallations', 'githubRepos', 'workingRules', 'releaseFeeds',
  'githubLinks', 'changelogEntries', 'whatsTrueLinks', 'docs', 'docRevisions', 'docLinks', 'docMedia',
  'databases', 'databaseRows', 'databaseComments', 'databaseRelationEdges', 'databaseViews',
  'databaseForms', 'databaseTemplates', 'databaseChanges', 'boards', 'boardOps', 'boardComments',
  'boardMedia', 'runs', 'workspaces'];
const personal = ['members', 'messages', 'issueActivity', 'databaseComments', 'boardComments',
  'historySessions', 'historyMessages', 'historyItems', 'workspaces', 'users'];
const NO_FILE = missing(540);
export default [
  signIn('xp'),
  own(m('workspaces:create', () => ({ name: 'Exports only' }), 'exportsWs')),
  own(m('projects:create', at(() => ({ name: 'Exports project' })), 'exportsProject')),
  own(m('channels:create', at((s) => ({ projectId: s.exportsProject, name: 'exports-only' })), 'exportsChannel')),
  own(q('exports:plan', at())),
  ...tables.map((table) => own(q('exports:page', at(() => ({ table, cursor: null }))))),
  own(q('exports:fileLinks', at(() => ({ storageIds: [] })))),
  own(q('exports:fileLinks', at(() => ({ storageIds: [NO_FILE] })))),
  own(q('exports:fileLinks', at(() => ({ storageIds: Array(26).fill(NO_FILE) })))),
  own(q('exports:personalPlan', () => ({}))),
  ...personal.map((table) => own(q('exports:personalPage', () => ({ table, cursor: null })))),
  ...['users', 'historySessions', 'mcpTokens', 'nothing'].map((table) => own(q('exports:page', at(() => ({ table, cursor: null }))))),
  ...['apiKeys', 'docs', 'runs', 'mcpTokens', 'nothing'].map((table) => own(q('exports:personalPage', () => ({ table, cursor: null })))),
  own(q('exports:page', at(() => ({ table: 'messages', cursor: 'not a cursor' })))),
  own(q('exports:personalPage', () => ({ table: 'messages', cursor: 'not a cursor' }))),
  own(q('exports:page', at(() => ({ table: 'workspaces', cursor: 'ignored' })))),
  own(q('exports:personalPage', () => ({ table: 'users', cursor: 'ignored' }))),
  own(q('exports:page', at(() => ({ table: 'messages' })))),
  own(q('exports:plan', () => ({ workspaceId: missing(10017) }))),
  by('xz', q('exports:personalPlan', () => ({}))),
  by('xz', q('exports:personalPage', () => ({ table: 'messages', cursor: null }))),
  signIn('xg'),
  by('xg', q('exports:plan', at())),
  by('xg', q('exports:page', at(() => ({ table: 'messages', cursor: null })))),
  by('xg', q('exports:fileLinks', at(() => ({ storageIds: [] })))),
  own(m('rooms:createCode', at(), 'exportsCode', (v) => v.display)),
  by('xg', m('rooms:enter', (s) => ({ code: s.exportsCode }))),
  by('xg', q('workspaces:get', at(), 'exportsGuest', (v) => v.me._id)),
  by('xg', q('exports:plan', at())),
  own(m('members:setRole', (s) => ({ memberId: s.exportsGuest, role: 'admin' }))),
  by('xg', q('exports:plan', at())),
  by('xg', q('exports:page', at(() => ({ table: 'channels', cursor: null })))),
  own(m('members:setRole', (s) => ({ memberId: s.exportsGuest, role: 'member' }))),
  by('xg', q('exports:page', at(() => ({ table: 'messages', cursor: 'not a cursor' })))),
  own(m('members:remove', (s) => ({ memberId: s.exportsGuest }))),
  by('xg', q('exports:fileLinks', at(() => ({ storageIds: [NO_FILE] })))),
];
