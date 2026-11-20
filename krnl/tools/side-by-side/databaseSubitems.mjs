/* TS: hub/convex/databaseSubitems.ts. Own databases and rows: both mutations, attach/detach,
   descendants, all refusal messages, permission and argument checks, and atomic refused adds.
   Conversion is kept open with more than 100 rows. The two small databases are new ones in the
   shared workspace; no shared database or project is changed. The count limit uses a 50,000-row
   database in a workspace of its own (suo's), so no later script reads past its rows.
   Legacy missing fields, archived database flags and archived descendants are seeded only in Rust
   tests: public writes supply those fields, and databases have no public archive mutation.
   Timing and client read counts are not compared. UUID batch ids and times are normalised by lib.mjs. */
import { by, m, missing, q, signIn } from './lib.mjs';

const NO_DB = missing(10110);
const NO_ROW = missing(10111);
const on = (path, more = () => ({}), keep, pick) => m(path, (s) => ({ databaseId: s.subDb, ...more(s) }), keep, pick);
const move = (row, parent) => on('databaseSubitems:setParent', (s) => ({ rowId: s.subRows[row], parentId: parent === null ? null : s.subRows[parent] }));
const add = (row, keep) => on('databaseSubitems:add', (s) => ({ rowId: s.subRows[row] }), keep);
const view = () => q('databases:view', (s) => ({ databaseId: s.subDb, request: { nested: true } }));
const props = [{ id: 'title', name: 'Name', type: 'title' }, { id: 'text', name: 'Text', type: 'text' }];

export default [
  m('databases:create', (s) => ({ workspaceId: s.ws, name: 'Sub-items only', properties: props }), 'subDb'),
  on('databases:rowsAdd', () => ({ batchId: 'subitems-seed', rows: Array.from({ length: 9 }, (_, i) => ({ title: `Row ${i}` })) }), 'subRows', (v) => v.ids),
  m('databases:create', (s) => ({ workspaceId: s.ws, name: 'Sub-items other' }), 'subOther'),
  m('databases:rowsAdd', (s) => ({ databaseId: s.subOther, batchId: 'subitems-other', rows: [{}] }), 'subForeign', (v) => v.ids[0]),
  move(1, 0), move(2, 1), move(1, 3), view(), move(1, null), view(),
  add(0, 'subAdded'),
  q('databases:row', (s) => ({ databaseId: s.subDb, rowId: s.subAdded.ids[0] })),
  q('databases:history', (s) => ({ databaseId: s.subDb, rowId: s.subAdded.ids[0] })),
  on('databaseSubitems:setParent', (s) => ({ rowId: s.subAdded.ids[0], parentId: null })),
  view(),
  // Same parent still records a change, and cycles are refused before the depth check.
  move(1, 0), move(1, 0), move(0, 2), move(0, 0),
  move(3, 2), move(4, 3), move(5, 4), add(4),
  // The root would fit, but its descendant would exceed five levels.
  move(7, 6), move(6, 3),
  on('databaseSubitems:setParent', () => ({ rowId: NO_ROW, parentId: null })),
  on('databaseSubitems:setParent', (s) => ({ rowId: s.subForeign, parentId: null })),
  on('databaseSubitems:setParent', (s) => ({ rowId: s.subRows[8], parentId: NO_ROW })),
  on('databaseSubitems:setParent', (s) => ({ rowId: s.subRows[8], parentId: s.subForeign })),
  on('databaseSubitems:add', () => ({ rowId: NO_ROW })),
  on('databaseSubitems:add', (s) => ({ rowId: s.subForeign })),
  on('databases:rowsUpdate', (s) => ({ batchId: 'subitems-archive', edits: [{ rowId: s.subRows[8], values: {}, archived: true }] })),
  on('databaseSubitems:setParent', (s) => ({ rowId: s.subRows[8], parentId: null })),
  on('databaseSubitems:setParent', (s) => ({ rowId: s.subRows[0], parentId: s.subRows[8] })),
  add(8),
  m('databaseSubitems:setParent', () => ({ databaseId: NO_DB, rowId: NO_ROW, parentId: null })),
  m('databaseSubitems:add', () => ({ databaseId: NO_DB, rowId: NO_ROW })),
  signIn('sux'),
  by('sux', on('databaseSubitems:setParent', (s) => ({ rowId: s.subRows[0], parentId: null }))),
  by('sux', add(0)),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws, perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } }), 'subViewCode', (v) => v.display),
  signIn('suv'),
  by('suv', m('rooms:enter', (s) => ({ code: s.subViewCode }))),
  by('suv', move(1, null)), by('suv', add(0)),
  // Required nullable parent, unknown arguments and table-specific ids.
  on('databaseSubitems:setParent', (s) => ({ rowId: s.subRows[0] })),
  on('databaseSubitems:setParent', (s) => ({ rowId: s.subRows[0], parentId: null, extra: true })),
  m('databaseSubitems:setParent', (s) => ({ databaseId: s.subRows[0], rowId: s.subRows[0], parentId: null })),
  on('databaseSubitems:setParent', (s) => ({ rowId: s.subDb, parentId: null })),
  on('databaseSubitems:setParent', (s) => ({ rowId: s.subRows[0], parentId: s.subDb })),
  on('databaseSubitems:add', (s) => ({ rowId: s.subRows[0], parentId: null })),
  m('databaseSubitems:add', (s) => ({ databaseId: s.subRows[0], rowId: s.subRows[0] })),
  on('databaseSubitems:add', (s) => ({ rowId: s.subDb })),
  on('databases:rowsAdd', () => ({ batchId: 'subitems-convert-rows', rows: Array.from({ length: 101 }, (_, i) => ({ title: `Conversion ${i}`, text: '1' })) })),
  on('databases:convertProperty', () => ({ batchId: 'subitems-convert', property: { id: 'text', name: 'Text', type: 'number' } })),
  move(1, null), add(0),
  on('databases:cancelConversion'),
  // A canonical count limit cannot be reached with a small fixture through the public API.
  signIn('suo'),
  by('suo', m('workspaces:create', () => ({ name: 'Sub-items count limit' }), 'subFullWs')),
  by('suo', m('databases:create', (s) => ({ workspaceId: s.subFullWs, name: 'Sub-items count limit' }), 'subFull')),
  ...Array.from({ length: 100 }, (_, batch) => by('suo', m('databases:rowsAdd', (s) => ({
    databaseId: s.subFull, batchId: `subitems-full-${batch}`,
    rows: Array.from({ length: 500 }, (_, i) => ({ title: `Full ${batch * 500 + i}` })),
  })))),
  by('suo', m('databaseSubitems:add', (s) => ({ databaseId: s.subFull, rowId: NO_ROW }))),
  q('databases:get', (s) => ({ databaseId: s.subDb })),
];
