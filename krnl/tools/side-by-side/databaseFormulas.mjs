/* TS: hub/convex/databaseFormulas.ts: preview, all result types, parse/dependency and row errors,
   five-row sampling, and missing database, membership, docs access and folder refusals.
   Everything belongs to this script's workspace and project. Kept steps were traced against
   databaseFormulas.ts, databases.ts, rooms.ts and folders.ts. Imported incomplete rows, archived
   databases, removed memberships and missing/purging projects need direct store fixtures, so are
   covered in Rust. The inherited read_only refusal needs workspace deletion and a recent sign-in;
   that session flow is outside the runner and is covered in Rust too. Old raw-NUL dependencies
   require SQL-only fixtures that hosted JSONB cannot seed; Rust covers their persistence refusal.
   The final fresh escaped-output control covers ordinary storedJson behaviour. No clock formulas are used. */
import { by, m, missing, q, signIn } from './lib.mjs';

const owner = (step) => by('fpo', step);
const viewer = (step) => by('fpv', step);
const denied = (step) => by('fpn', step);
const outsider = (step) => by('fpx', step);
const levels = (docs) => ({ chat: 'none', issues: 'none', docs, boards: 'none', agents: 'none' });
const args = (s, expression = '1', resultType = 'number', more = {}) => ({
  databaseId: s.formulaDb, propertyId: 'preview', name: 'Preview', expression, resultType, ...more,
});
const preview = (expression, type = 'number', more = () => ({})) =>
  owner(q('databaseFormulas:preview', (s) => args(s, expression, type, more(s))));

export default [
  signIn('fpo'),
  owner(m('workspaces:create', () => ({ name: 'Formula previews' }), 'formulaWs')),
  owner(m('projects:create', (s) => ({ workspaceId: s.formulaWs, name: 'Formula project' }), 'formulaProject')),
  owner(m('databases:create', (s) => ({
    workspaceId: s.formulaWs, projectId: s.formulaProject, name: 'Preview rows', properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
    ],
  }), 'formulaDb')),
  preview('1'), // Empty database.
  preview('1 +'), // Parse fails even without rows.
  owner(m('databases:rowsAdd', (s) => ({ databaseId: s.formulaDb, batchId: 'formula-preview-rows', rows: [
    { title: 'One', amount: 3 }, { title: 'Two', amount: 0 }, { title: 'Three' },
    { title: 'Four', amount: 4 }, { title: 'Five', amount: 5 }, { title: 'Six', amount: 6 },
    { title: 'Seven', amount: 7 },
  ] }), 'formulaRows', (v) => v.ids)),
  preview('prop("Amount") * 2'),
  preview('prop("Name") + "!"', 'text'),
  preview('date("2026-10-09")', 'date'),
  preview('empty(prop("Amount"))', 'checkbox'),
  preview('null'),
  preview('eval("1")'),
  preview('prop(1)'),
  preview('1 / 0'),
  preview('6 / prop("Amount")'), // One row fails; the blank amount remains null.
  preview('prop("Absent")'),
  preview('true'), // Wrong result type.
  preview('"Draft title"', 'text', () => ({ propertyId: 'title', name: 'Draft name' })),
  // A saved formula binds Amount to its id. Renaming the input keeps the draft's binding usable.
  owner(m('databases:properties', (s) => ({ databaseId: s.formulaDb, properties: [
    { id: 'title', name: 'Name', type: 'title' }, { id: 'amount', name: 'Amount', type: 'number' },
    { id: 'preview', name: 'Saved', type: 'formula', settings: { formula: { expression: 'prop("Amount")', resultType: 'number' } } },
  ] }))),
  owner(q('databases:get', (s) => ({ databaseId: s.formulaDb }), 'formulaProperties', (v) => v.database.properties)),
  owner(m('databases:properties', (s) => ({ databaseId: s.formulaDb,
    properties: s.formulaProperties.map((p) => p.id === 'amount' ? { ...p, name: 'Renamed amount' } : p),
  }))),
  preview('prop("Amount") * 3'),
  // Bad arguments are refused by the validators before any database checks.
  preview('1', 'number', () => ({ databaseId: 'invalid' })),
  preview('1', 'number', (s) => ({ databaseId: s.formulaWs })),
  preview('1', 'text', () => ({ extra: true })),
  preview('1', 'title'),
  preview('1', 'number', () => ({ databaseId: missing(10110) })),
  owner(m('rooms:createCode', (s) => ({ workspaceId: s.formulaWs, perms: levels('view') }), 'formulaViewCode', (v) => v.display)),
  owner(m('rooms:createCode', (s) => ({ workspaceId: s.formulaWs, perms: levels('none') }), 'formulaNoneCode', (v) => v.display)),
  signIn('fpv'),
  viewer(m('rooms:enter', (s) => ({ code: s.formulaViewCode }))),
  viewer(q('databaseFormulas:preview', (s) => args(s, '1'))),
  signIn('fpn'),
  denied(m('rooms:enter', (s) => ({ code: s.formulaNoneCode }))),
  denied(q('databaseFormulas:preview', (s) => args(s, 'eval("1")'))),
  signIn('fpx'),
  outsider(q('databaseFormulas:preview', (s) => args(s, 'eval("1")'))),
  outsider(q('databaseFormulas:preview', (s) => args(s, '1', 'number', { databaseId: missing(10110) }))),
  owner(m('folders:create', (s) => ({ projectId: s.formulaProject, name: 'Hidden previews' }), 'formulaFolder')),
  owner(m('folders:setAccess', (s) => ({ folderId: s.formulaFolder, members: [] }))),
  owner(m('databases:create', (s) => ({ workspaceId: s.formulaWs, projectId: s.formulaProject, folderId: s.formulaFolder,
    name: 'Private preview' }), 'formulaPrivateDb')),
  viewer(q('databaseFormulas:preview', (s) => args(s, 'eval("1")', 'number', { databaseId: s.formulaPrivateDb }))),
  // Fresh decoded NUL output is allowed on materialisation and conversion, then storedJson cleans it.
  owner(m('databases:create', (s) => ({ workspaceId: s.formulaWs, name: 'Fresh computation', properties: [
    { id: 'title', name: 'Name', type: 'title' }, { id: 'notes', name: 'Notes', type: 'text' },
    { id: 'calc', name: 'Computed', type: 'formula', settings: { formula: {
      expression: 'prop("Notes") + "\\u0000!"', resultType: 'text',
    } } },
  ] }), 'formulaFreshDb')),
  owner(m('databases:rowsAdd', (s) => ({ databaseId: s.formulaFreshDb, batchId: 'fresh-formula-rows', rows: [{ title: 'Fresh', notes: 'A' }] }),
    'formulaFreshRows', (v) => v.ids)),
  owner(m('databases:saveView', (s) => ({ databaseId: s.formulaFreshDb, name: 'Computed', type: 'table',
    config: { sorts: [{ propertyId: 'calc', direction: 'asc' }] } }), 'formulaFreshView')),
  owner(m('databases:saveView', (s) => ({ databaseId: s.formulaFreshDb, viewId: s.formulaFreshView,
    name: 'Computed', type: 'table', config: {} }))),
  owner(m('databases:convertProperty', (s) => ({ databaseId: s.formulaFreshDb,
    property: { id: 'calc', name: 'Computed', type: 'text' }, batchId: 'fresh-formula-output' }))),
  owner(q('databases:row', (s) => ({ databaseId: s.formulaFreshDb, rowId: s.formulaFreshRows[0] }))),
  owner(q('databases:history', (s) => ({ databaseId: s.formulaFreshDb, rowId: s.formulaFreshRows[0] }))),
];
