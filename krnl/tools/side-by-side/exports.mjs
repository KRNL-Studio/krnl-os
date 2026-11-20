/* exports.ts: all five public queries on an export-only person's own workspace and fixtures.
   Plans, raw and empty pages, a row an admin may not read (another's personal database view), a
   removed member's shape, personal scope with rows of the person's own, role changes, missing
   files, cursors resumed or refused by scope, and deterministic refusals are compared. Signed URLs
   are ephemeral and cannot be compared; real authorised app/credential downloads are covered in
   scoped Rust tests. A cursor holds clocks and ids, so a resumed page is asked for with a cursor
   each side builds from its own rows. Markdown contains clock stamps and id suffixes, which lib.mjs
   does not normalise, so no workspace page with Markdown (messages, issues, docs) is compared; those
   layouts are Rust assertions. Rows are written after the workspace pages that would carry their
   Markdown. Attachments and file links need upload bytes, which the runner cannot send. "Only a
   person can export a workspace" needs an agent's session, which the runner has none of. */
import { by, idOf, jobs, m, missing, q, signIn } from './lib.mjs';
const own = (step) => by('xp', step);
const at = (more = () => ({})) => (s) => ({ workspaceId: s.exportsWs, ...more(s) });
// A cursor as exportWalk.ts encodeCursor writes one, for this person's export of a table.
const cursorOf = (s, table, pos, workspaceId = s.exportsWs) => JSON.stringify({ v: 1, scope: `workspace:${workspaceId}:${s.exportsMe}:${table}`, pos });
// A row's position as exportWalk.ts posOf writes it, for a hop whose free index field is `field`.
const posOf = (row, field) => [row[field] ?? null, row._creationTime, row._id];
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
  own(m('databases:create', at((s) => ({ projectId: s.exportsProject, name: 'Exported table' })), 'exportsDb')),
  own(m('databases:saveView', (s) => ({ databaseId: s.exportsDb, name: 'Only mine', type: 'list', visibility: 'personal', config: {} }))),
  own(m('databases:rowsAdd', (s) => ({ databaseId: s.exportsDb, batchId: 'exports-1', rows: [{ title: 'Exported row' }] }))),
  own(q('workspaces:get', at(), 'exportsMe', (v) => v.me._id)),
  jobs(),
  own(q('exports:plan', at())),
  ...tables.map((table) => own(q('exports:page', at(() => ({ table, cursor: null }))))),
  own(q('exports:fileLinks', at(() => ({ storageIds: [] })))),
  own(q('exports:fileLinks', at(() => ({ storageIds: [NO_FILE] })))),
  own(q('exports:fileLinks', at(() => ({ storageIds: Array(26).fill(NO_FILE) })))),
  own(q('exports:personalPlan', () => ({}))),
  own(m('messages:send', (s) => ({ channelId: s.exportsChannel, body: 'Mine to export' }))),
  own(m('issues:create', (s) => ({ projectId: s.exportsProject, title: 'Exported issue' }), 'exportsIssue', idOf)),
  own(m('issues:comment', (s) => ({ issueId: s.exportsIssue, body: 'My comment' }))),
  jobs(),
  ...personal.map((table) => own(q('exports:personalPage', () => ({ table, cursor: null })))),
  ...['users', 'historySessions', 'mcpTokens', 'nothing'].map((table) => own(q('exports:page', at(() => ({ table, cursor: null }))))),
  ...['apiKeys', 'docs', 'runs', 'mcpTokens', 'nothing'].map((table) => own(q('exports:personalPage', () => ({ table, cursor: null })))),
  own(q('exports:page', at(() => ({ table: 'messages', cursor: 'not a cursor' })))),
  own(q('exports:personalPage', () => ({ table: 'messages', cursor: 'not a cursor' }))),
  own(q('exports:page', at(() => ({ table: 'workspaces', cursor: 'ignored' })))),
  own(q('exports:personalPage', () => ({ table: 'users', cursor: 'ignored' }))),
  own(q('exports:page', at(() => ({ table: 'messages' })))),
  own(q('exports:page', at((s) => ({ table: 'channels', cursor: cursorOf(s, 'channels', [[null, 0, '']]) })))),
  // Past every project id. The value is a string like the field's own: today's backend orders index
  // values as jsonb, where a number sorts above every string, and the core orders them as Convex does.
  own(q('exports:page', at((s) => ({ table: 'channels', cursor: cursorOf(s, 'channels', [['z'.repeat(40), 0, '']]) })))),
  // #general (no project) and exports-only, by workspaceId_and_projectId. After the first, the other is
  // left; after the last, nothing.
  own(q('exports:page', at(() => ({ table: 'channels', cursor: null })), 'exportsChannels', (v) => v.rows)),
  own(q('exports:page', at((s) => ({ table: 'channels', cursor: cursorOf(s, 'channels', [posOf(s.exportsChannels[0], 'projectId')]) })))),
  own(q('exports:page', at((s) => ({ table: 'channels', cursor: cursorOf(s, 'channels', [posOf(s.exportsChannels.at(-1), 'projectId')]) })))),
  own(q('exports:page', at((s) => ({ table: 'messages', cursor: cursorOf(s, 'channels', [[null, 0, '']]) })))),
  own(q('exports:page', at((s) => ({ table: 'messages', cursor: cursorOf(s, 'messages', [[null, 0, '']], s.ws) })))),
  own(q('exports:page', at((s) => ({ table: 'messages', cursor: cursorOf(s, 'messages', []) })))),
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
  by('xg', q('exports:page', at(() => ({ table: 'databaseViews', cursor: null })))),
  own(m('members:setRole', (s) => ({ memberId: s.exportsGuest, role: 'member' }))),
  by('xg', q('exports:page', at(() => ({ table: 'messages', cursor: 'not a cursor' })))),
  own(m('members:remove', (s) => ({ memberId: s.exportsGuest }))),
  own(q('exports:page', at(() => ({ table: 'members', cursor: null })))),
  by('xg', q('exports:fileLinks', at(() => ({ storageIds: [NO_FILE] })))),
];
