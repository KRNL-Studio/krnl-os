/* databasePages.ts (a row's comments) and the agent's db_row_comments, db_row_comment,
   db_row_comment_delete and doc_update, all in a workspace of this script's own, so nothing a later
   script reads changes. pgo makes it and owns it; pgc may comment on docs and pgv may only view them,
   each let in by a room code with those levels; pgx is in no workspace. Three keys, one a level each,
   each speaking as its first name only. Every kept step was traced by hand against databasePages.ts,
   agentApi.ts and docs.ts: the owner makes what the others use, and each kept comment is written by
   someone with comment access on a live row. A second page of comments is left out: its cursor is
   opaque by design, and the Rust tests page through 51 comments. */
import { agent, by, jobs, m, mayFail, missing, q, signIn } from './lib.mjs';

const pgo = (s) => by('pgo', s);
const pgc = (s) => by('pgc', s);
const pgv = (s) => by('pgv', s);
const pgx = (s) => by('pgx', s);
const levels = (docs) => ({ chat: 'view', issues: 'view', docs, boards: 'view', agents: 'view' });
const NO_DATABASE = missing(10110);
const NO_ROW = missing(10111);
const NO_COMMENT = missing(10114);
const NO_DOC = missing(10005);
const as = (key, name) => (action, args = () => ({}), keep, pick) =>
  agent(action, (s) => ({ key: s[key], agent: name, args: args(s) }), keep, pick);
const bot = as('pagesKey', 'Pages Side Bot');
const commenter = as('pagesCommentKey', 'Pages Side Commenter');
const viewer = as('pagesViewKey', 'Pages Side Viewer');
/** The first row, by the app's argument names and by the agent's. */
const onRow = (more = () => ({})) => (s) => ({ databaseId: s.pagesDb, rowId: s.pagesRows[0], ...more(s) });
const atRow = (more = () => ({})) => (s) => ({ database: s.pagesDb, row: s.pagesRows[0], ...more(s) });
const title = [{ id: 'title', name: 'Name', type: 'title' }];

export default [
  signIn('pgo'),
  pgo(m('workspaces:create', () => ({ name: 'Row pages' }), 'pagesWs')),
  pgo(m('databases:create', (s) => ({ workspaceId: s.pagesWs, name: 'Pages leads', properties: title }), 'pagesDb')),
  pgo(m('databases:create', (s) => ({ workspaceId: s.pagesWs, name: 'Pages other', properties: title }), 'pagesOtherDb')),
  // rowsAdd answers { ids, ... }; both rows are live until the second is archived below.
  pgo(m('databases:rowsAdd', (s) => ({ databaseId: s.pagesDb, batchId: 'pages-rows', rows: [{ title: 'Acme' }, { title: 'Bee' }] }), 'pagesRows', (v) => v.ids)),
  pgo(m('rooms:createCode', (s) => ({ workspaceId: s.pagesWs, perms: levels('comment') }), 'pagesCommentCode', (v) => v.display)),
  pgo(m('rooms:createCode', (s) => ({ workspaceId: s.pagesWs, perms: levels('view') }), 'pagesViewCode', (v) => v.display)),
  signIn('pgc'),
  pgc(m('rooms:enter', (s) => ({ code: s.pagesCommentCode }))),
  signIn('pgv'),
  pgv(m('rooms:enter', (s) => ({ code: s.pagesViewCode }))),
  signIn('pgx'),
  pgo(mayFail(m('keys:create', (s) => ({ workspaceId: s.pagesWs, label: 'Row pages device' }), 'pagesKey', (v) => v.key))),
  pgo(mayFail(m('keys:create', (s) => ({ workspaceId: s.pagesWs, label: 'Row pages commenter', perms: levels('comment') }), 'pagesCommentKey', (v) => v.key))),
  pgo(mayFail(m('keys:create', (s) => ({ workspaceId: s.pagesWs, label: 'Row pages viewer', perms: levels('view') }), 'pagesViewKey', (v) => v.key))),

  // databasePages:comment: view is not enough; comment access writes one, trimmed; then each refusal.
  pgv(m('databasePages:comment', onRow(() => ({ body: 'No' })))),
  pgc(m('databasePages:comment', onRow(() => ({ body: 'Quoted ₹20,000' })), 'pagesTheirs')),
  pgo(m('databasePages:comment', onRow(() => ({ body: '  Owner note  ' })), 'pagesOwners')),
  pgo(m('databasePages:comment', onRow(() => ({ body: '   ' })))),
  pgo(m('databasePages:comment', onRow(() => ({ body: 'x'.repeat(10001) })))),
  pgo(m('databasePages:comment', (s) => ({ databaseId: NO_DATABASE, rowId: s.pagesRows[0], body: 'Hi' }))),
  pgo(m('databasePages:comment', (s) => ({ databaseId: s.pagesOtherDb, rowId: s.pagesRows[0], body: 'Hi' }))),
  pgx(m('databasePages:comment', onRow(() => ({ body: 'Hi' })))),

  // databasePages:comments: canRemove differs by who reads.
  pgv(q('databasePages:comments', onRow())),
  pgc(q('databasePages:comments', onRow())),
  pgo(q('databasePages:comments', onRow())),
  pgo(q('databasePages:comments', (s) => ({ databaseId: NO_DATABASE, rowId: s.pagesRows[0] }))),
  pgo(q('databasePages:comments', (s) => ({ databaseId: s.pagesDb, rowId: NO_ROW }))),
  pgo(q('databasePages:comments', (s) => ({ databaseId: s.pagesOtherDb, rowId: s.pagesRows[0] }))),
  pgx(q('databasePages:comments', onRow())),

  // databasePages:removeComment: view is refused by the row check, another's needs edit access.
  pgv(m('databasePages:removeComment', (s) => ({ commentId: s.pagesTheirs }))),
  pgc(m('databasePages:removeComment', (s) => ({ commentId: s.pagesOwners }))),
  pgo(m('databasePages:removeComment', () => ({ commentId: NO_COMMENT }))),
  pgx(m('databasePages:removeComment', (s) => ({ commentId: s.pagesOwners }))),
  pgc(m('databasePages:removeComment', (s) => ({ commentId: s.pagesTheirs }))),

  // An archived row takes no comments and gives none up, nor through the agent below.
  pgo(m('databasePages:comment', (s) => ({ databaseId: s.pagesDb, rowId: s.pagesRows[1], body: 'Before archive' }), 'pagesArchivedComment')),
  pgo(m('databases:rowsUpdate', (s) => ({ databaseId: s.pagesDb, batchId: 'pages-archive', edits: [{ rowId: s.pagesRows[1], values: {}, archived: true }] }))),
  pgo(m('databasePages:comment', (s) => ({ databaseId: s.pagesDb, rowId: s.pagesRows[1], body: 'After archive' }))),
  pgo(q('databasePages:comments', (s) => ({ databaseId: s.pagesDb, rowId: s.pagesRows[1] }))),
  pgo(m('databasePages:removeComment', (s) => ({ commentId: s.pagesArchivedComment }))),

  // The agent's row comments. db_row_comment answers { id }; its kept steps use a key keys:create may not
  // have made, so they may fail.
  bot('checkin'),
  commenter('checkin'),
  viewer('checkin'),
  mayFail(bot('db_row_comment', atRow(() => ({ text: '  The date is 3 March  ' })), 'pagesBotComment', (v) => v.result.id)),
  bot('db_row_comment', atRow(() => ({ text: '   ' }))),
  bot('db_row_comment', atRow(() => ({ text: 'x'.repeat(10001) }))),
  bot('db_row_comment', atRow()),
  bot('db_row_comment', (s) => ({ row: s.pagesRows[0], text: 'Hi' })),
  bot('db_row_comment', (s) => ({ database: 'not-an-id', row: s.pagesRows[0], text: 'Hi' })),
  bot('db_row_comment', (s) => ({ database: s.pagesDb, row: 'not-an-id', text: 'Hi' })),
  bot('db_row_comment', (s) => ({ database: s.pagesOtherDb, row: s.pagesRows[0], text: 'Hi' })),
  bot('db_row_comment', (s) => ({ database: s.pagesDb, row: s.pagesRows[1], text: 'Hi' })),
  bot('db_row_comments', atRow()),
  bot('db_row_comments', atRow(() => ({ cursor: 5 }))),
  bot('db_row_comments', (s) => ({ database: NO_DATABASE, row: s.pagesRows[0] })),
  commenter('db_row_comments', atRow()),
  viewer('db_row_comments', atRow()),
  viewer('db_row_comment', atRow(() => ({ text: 'Again' }))),
  mayFail(commenter('db_row_comment', atRow(() => ({ text: 'From the commenter' })), 'pagesCommenterBotComment', (v) => v.result.id)),
  commenter('db_row_comment_delete', (s) => ({ id: s.pagesBotComment })),
  viewer('db_row_comment_delete', (s) => ({ id: s.pagesCommenterBotComment })),
  bot('db_row_comment_delete'),
  bot('db_row_comment_delete', () => ({ id: 'not-an-id' })),
  bot('db_row_comment_delete', () => ({ id: NO_COMMENT })),
  commenter('db_row_comment_delete', (s) => ({ id: s.pagesCommenterBotComment })),
  bot('db_row_comment_delete', (s) => ({ id: s.pagesOwners })),
  bot('db_row_comments', atRow()),

  // doc_update on the row's page renames and archives the row; the page's own settings stay its own.
  pgo(m('databases:ensurePage', (s) => ({ databaseId: s.pagesDb, rowId: s.pagesRows[0] }), 'pagesPage')),
  jobs(),
  bot('doc_update', (s) => ({ id: s.pagesPage, title: '  Acme Ltd  ' })),
  pgo(q('databases:row', (s) => ({ databaseId: s.pagesDb, rowId: s.pagesRows[0] }))),
  bot('doc_update', (s) => ({ id: s.pagesPage, icon: '🚀', font: 'serif' })),
  bot('doc_update', (s) => ({ id: s.pagesPage, icon: null, font: 'default' })),
  bot('doc_update', (s) => ({ id: s.pagesPage, font: 'comic' })),
  bot('doc_update', (s) => ({ id: s.pagesPage, title: null })),
  bot('doc_update', (s) => ({ id: s.pagesPage, title: 'Renamed', archived: null })),
  bot('doc_update', (s) => ({ id: s.pagesPage, title: 't'.repeat(2001) })),
  bot('doc_update', (s) => ({ id: s.pagesPage, title: 'r'.repeat(300) })),
  bot('doc_update', (s) => ({ id: s.pagesPage, icon: 'x'.repeat(33) })),
  bot('doc_update', (s) => ({ id: s.pagesPage, icon: 5 })),
  bot('doc_update', (s) => ({ id: s.pagesPage, project: '', title: 'Changed' })),
  bot('doc_update'),
  bot('doc_update', () => ({ id: NO_DOC })),
  viewer('doc_update', (s) => ({ id: s.pagesPage, title: 'Mine now' })),
  commenter('doc_update', (s) => ({ id: s.pagesPage, title: 'Mine now' })),
  pgo(m('docs:update', (s) => ({ docId: s.pagesPage, title: 'Acme by hand' }))),
  pgc(m('docs:update', (s) => ({ docId: s.pagesPage, title: 'Denied' }))),
  pgo(q('docs:get', (s) => ({ docId: s.pagesPage }))),
  // Archiving the page archives its row. The page of an archived row is no page to docPlace, so it is
  // refused until the row comes back, which brings the page back with it.
  bot('doc_update', (s) => ({ id: s.pagesPage, archived: true })),
  bot('db_row_comments', atRow()),
  bot('doc_update', (s) => ({ id: s.pagesPage, archived: false })),
  pgo(m('databases:rowsUpdate', (s) => ({ databaseId: s.pagesDb, batchId: 'pages-restore', edits: [{ rowId: s.pagesRows[0], values: {}, archived: false }] }))),
  pgo(q('databases:row', (s) => ({ databaseId: s.pagesDb, rowId: s.pagesRows[0] }))),
  pgo(q('docs:get', (s) => ({ docId: s.pagesPage }))),

  // doc_update on a page of its own, with a subpage that archives and restores with it.
  pgo(m('docs:create', (s) => ({ workspaceId: s.pagesWs, title: 'Pages plan' }), 'pagesDoc')),
  pgo(m('docs:create', (s) => ({ workspaceId: s.pagesWs, parentId: s.pagesDoc, title: 'Pages venues' }), 'pagesSub')),
  jobs(),
  bot('doc_update', (s) => ({ id: s.pagesDoc, title: 't'.repeat(201) })),
  bot('doc_update', () => ({ id: 'Pages plan', archived: true })),
  pgo(q('docs:get', (s) => ({ docId: s.pagesSub }))),
  bot('doc_update', () => ({ id: 'Pages plan', archived: false })),
  bot('doc_update', (s) => ({ id: s.pagesDoc, archived: false })),
  bot('doc_update', (s) => ({ id: s.pagesDoc, title: '' })),
  pgo(q('docs:get', (s) => ({ docId: s.pagesSub }))),
];
