/* databaseExport.ts: our own databases, rows, project and folder. Both queries, row and comment
   paging, live and absent pages, archived rows, cell values, personal views and deterministic
   refusals. Invalid row-page links require corrupt stored data and are covered in database_export's
   Rust tests, as are legacy archived databases. The conversion refusal is tested there too: starting
   a paused conversion returns a raw opaque `cursor` containing each backend's ids and clock, which
   this runner cannot normalise (only `continueCursor` is normalised for index cursors). Non-empty
   attachment paging and the 1000-item caps are also Rust fixtures: the runner cannot upload files,
   whose one-use URLs differ by design. No shared resource is changed. */
import { by, m, missing, q, signIn } from './lib.mjs';

const NO_DATABASE = missing(10110);
const NO_ROW = missing(10111);
const at = (more = () => ({})) => (s) => ({ databaseId: s.exportDb, ...more(s) });
const on = (resource, more = () => ({})) => at((s) => ({ rowId: s.exportRows[0], resource, ...more(s) }));
const props = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'text', name: 'Notes', type: 'text' },
  { id: 'amount', name: 'Amount', type: 'number' },
  { id: 'checked', name: 'Checked', type: 'checkbox' },
  { id: 'date', name: 'Date', type: 'date' },
  { id: 'email', name: 'Email', type: 'email' },
  { id: 'url', name: 'Website', type: 'url' },
  { id: 'tags', name: 'Tags', type: 'multi_select', settings: { options: [{ id: 'big', name: 'Big, urgent', color: 'red' }] } },
];

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Export private' }), 'exportProject'),
  m('databases:create', (s) => ({ workspaceId: s.ws, projectId: s.exportProject, name: 'Export leads', properties: props }), 'exportDb'),
  m('databases:create', (s) => ({ workspaceId: s.ws, name: 'Export other' }), 'exportOther'),
  q('databaseExport:archivePage', at()),
  m('databases:rowsAdd', at(() => ({ batchId: 'export-first', rows: [
    { title: 'Acme', text: 'Quoted ₹20,000', amount: 20000, checked: true, date: { start: '2026-11-11' }, email: 'lead@example.com', url: 'https://example.com', tags: ['big'] },
    { title: 'Bee', amount: 0, checked: false },
  ] })), 'exportRows', (v) => v.ids),
  q('databaseExport:archiveDetails', on('attachments')),
  m('databases:ensurePage', at((s) => ({ rowId: s.exportRows[0] })), 'exportPage'),
  q('databaseExport:archivePage', at()),
  q('databaseExport:archiveDetails', on('attachments')),
  q('databaseExport:archiveDetails', on('attachments', () => ({ cursor: '_end_cursor' }))),
  // The comment page resumes with each side's own cursor. Archive comments stay raw and oldest first.
  ...Array.from({ length: 101 }, (_, i) => m('databasePages:comment', at((s) => ({ rowId: s.exportRows[0], body: `Export comment ${i}` })))),
  q('databaseExport:archiveDetails', on('comments'), 'exportComments', (v) => v.continueCursor),
  q('databaseExport:archiveDetails', on('comments', (s) => ({ cursor: s.exportComments }))),
  q('databaseExport:archiveDetails', on('comments', () => ({ cursor: '_end_cursor' }))),
  m('databases:rowsUpdate', at((s) => ({ batchId: 'export-archive', edits: [{ rowId: s.exportRows[0], values: {}, archived: true }] }))),
  q('databaseExport:archivePage', at()),
  q('databaseExport:archiveDetails', on('comments')),
  q('databaseExport:archiveDetails', on('attachments')),

  // Three batches put page boundaries inside batches. A row added after page one follows once.
  ...Array.from({ length: 3 }, (_, batch) => m('databases:rowsAdd', at(() => ({
    batchId: `export-batch-${batch}`, rows: Array.from({ length: 68 }, (_, i) => ({ title: `Lead ${batch}-${i}`, text: `${i}` })),
  })))),
  q('databaseExport:archivePage', at(), 'exportCursor', (v) => v.cursor),
  m('databases:rowsAdd', at(() => ({ batchId: 'export-late', rows: [{ title: 'Late lead' }] }))),
  q('databaseExport:archivePage', at((s) => ({ cursor: s.exportCursor })), 'exportCursor', (v) => v.cursor),
  q('databaseExport:archivePage', at((s) => ({ cursor: s.exportCursor }))),
  ...['', '0x64', '1.5', '9999', '{"not":"a sequence"}', 'NaN', 'Infinity'].map((cursor) => q('databaseExport:archivePage', at(() => ({ cursor })))),

  q('databaseExport:archivePage', () => ({ databaseId: NO_DATABASE })),
  q('databaseExport:archiveDetails', (s) => ({ databaseId: NO_DATABASE, rowId: s.exportRows[0], resource: 'comments' })),
  q('databaseExport:archiveDetails', on('comments', () => ({ rowId: NO_ROW }))),
  q('databaseExport:archiveDetails', (s) => ({ databaseId: s.exportOther, rowId: s.exportRows[0], resource: 'attachments' })),
  q('databaseExport:archiveDetails', on('comments', () => ({ cursor: 'bad' }))),
  q('databaseExport:archiveDetails', on('attachments', () => ({ cursor: 'bad' }))),
  q('databaseExport:archivePage', at(() => ({ extra: true }))),
  q('databaseExport:archivePage', at(() => ({ cursor: null }))),
  q('databaseExport:archiveDetails', on('unknown')),
  q('databaseExport:archiveDetails', on('comments', () => ({ resource: { comments: null } }))),
  q('databaseExport:archiveDetails', on('comments', () => ({ cursor: null }))),
  signIn('ex'),
  by('ex', q('databaseExport:archivePage', at())),
  by('ex', q('databaseExport:archiveDetails', on('comments'))),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws, perms: { docs: 'view', chat: 'none', issues: 'none', boards: 'none', agents: 'none' } }), 'exportInvite', (v) => v.display),
  by('ex', m('rooms:enter', (s) => ({ code: s.exportInvite }))),
  by('ex', m('databases:saveView', at(() => ({ name: 'My export', type: 'table', visibility: 'personal', config: {} })))),
  by('ex', q('databaseExport:archivePage', at())),
  q('databaseExport:archivePage', at()),
  m('folders:create', (s) => ({ projectId: s.exportProject, name: 'Export hidden' }), 'exportFolder'),
  m('folders:setAccess', (s) => ({ folderId: s.exportFolder, members: [] })),
  m('folders:file', (s) => ({ kind: 'database', id: s.exportDb, folderId: s.exportFolder })),
  by('ex', q('databaseExport:archivePage', at())),
  by('ex', q('databaseExport:archiveDetails', on('comments'))),
  q('databaseExport:archivePage', at()),
  q('databaseExport:archiveDetails', on('comments')),
];
