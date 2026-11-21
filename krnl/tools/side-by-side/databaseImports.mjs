/* databaseImports.ts: all six public functions, upload/replay/order/limits, owner-only access, an
   outsider and a viewer, mapped properties, two-pass failures, key updates and U+0000 refusal, a
   write-time duplicate-key failure, Undo of a failed import's batch, and mapped properties removed or
   made automatic after start. Own people/workspace/project/databases/state; jobs() settles the action
   before reading endings. Seeds equivalent parsed records and mapped properties: raw CSV/PapaParse,
   inference and client importMapping are outside this server port. The 40-second worker hand-over is
   implemented but not exercised here or by Rust tests. Internal process/stop, stale timers, the 50-row
   scan budget, the 100-error cap, a member removed or a chunk lost before process, mid-write
   cancellation, process rollback and template file copying need controlled storage/time and are
   covered in Rust tests. Non-BMP character limits use direct Rust calls so HTTP byte limits do not
   intercept them. No sleeps or direct internal calls here. */
import { by, jobs, m, missing, q, signIn } from './lib.mjs';
const own = (step) => by('importer', step);
const other = (step) => by('imppeer', step);
const start = (patch = {}, keep) => own(m('databaseImports:start', (s) => ({
  databaseId: s.importDb, batchId: 'import-batch', total: 2,
  columns: ['title', 'email', 'number'], newProperties: [], ...patch,
}), keep));
const startBy = (person) => by(person, m('databaseImports:start', (s) => ({
  databaseId: s.importDb, batchId: 'not-mine', total: 1, columns: ['title'], newProperties: [],
})));
const upload = (offset, records, patch = {}) => own(m('databaseImports:addChunk', (s) => ({ importId: s.importJob, offset, records, ...patch })));
const run = () => own(m('databaseImports:run', (s) => ({ importId: s.importJob })));
const get = () => own(q('databaseImports:get', (s) => ({ importId: s.importJob })));
const cancel = () => own(m('databaseImports:cancel', (s) => ({ importId: s.importJob })));
const latest = () => own(q('databaseImports:latest', (s) => ({ databaseId: s.importDb })));
const newNote = [{ id: 'notes', name: 'Notes', type: 'text' }];
export default [
  signIn('importer'),
  own(m('workspaces:create', () => ({ name: 'Import staging' }), 'importWs')),
  own(m('projects:create', (s) => ({ workspaceId: s.importWs, name: 'Import fixtures' }), 'importProject')),
  own(m('databases:create', (s) => ({ workspaceId: s.importWs, projectId: s.importProject, name: 'Import leads', properties: [
    { id: 'title', name: 'Name', type: 'title' }, { id: 'email', name: 'Email', type: 'email' },
    // This automatic cell uses the harness's clock name; arbitrary numeric cells stay literal.
    { id: 'number', name: 'Amount', type: 'number' }, { id: 'createdAt', name: 'Created', type: 'created_time' },
  ] }), 'importDb')),
  latest(),
  start({ databaseId: missing(10110) }),
  own(q('databaseImports:latest', () => ({ databaseId: missing(10110) }))),
  own(q('databaseImports:get', () => ({ importId: missing(10250) }))),
  own(m('databaseImports:cancel', () => ({ importId: missing(10250) }))),
  own(m('databaseImports:run', () => ({ importId: missing(10250) }))),
  own(m('databaseImports:addChunk', () => ({ importId: missing(10250), offset: 0, records: [] }))),
  ...[0, -1, 1.5, 50001].map((total) => start({ total })),
  ...['', '😀'.repeat(101)].map((batchId) => start({ batchId })),
  start({ columns: Array(101).fill(null) }),
  start({ columns: ['missing'] }),
  start({ columns: ['email'] }),
  start({ columns: ['title', 'title'] }),
  start({ columns: ['title', 'createdAt'] }),
  start({ keyProperty: 'notes' }),
  start({ keyProperty: null }),
  start({ extra: true }),
  start({ newProperties: [{ ...newNote[0], extra: true }] }),
  // Property creation must roll back when the mapping subsequently refuses.
  start({ columns: ['missing'], newProperties: newNote }),
  start({}, 'importJob'),
  start(),
  run(),
  upload(1, [['x']]),
  upload(0.5, []),
  upload(0, []),
  upload(0, Array(501).fill(['x'])),
  upload(0, [['x'], ['y'], ['z']]),
  upload(0, [['x', '', '', 'too many']]),
  upload(0, [['x'.repeat(2_000_001)]]),
  upload(0, [['One', 'one@example.com', '1,25,000']]),
  upload(0, []),
  upload(-0.5, Array(501).fill(['too', 'many', 'cells', 'ignored'])),
  upload(1, [['Two', 'two@example.com', '']]),
  get(), latest(),
  // Someone in no workspace, then a member who may only view docs.
  signIn('impout'),
  startBy('impout'),
  by('impout', q('databaseImports:latest', (s) => ({ databaseId: s.importDb }))),
  by('impout', q('databaseImports:get', (s) => ({ importId: s.importJob }))),
  own(m('rooms:createCode', (s) => ({ workspaceId: s.importWs, perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } }), 'importViewCode', (v) => v.display)),
  signIn('impview'),
  by('impview', m('rooms:enter', (s) => ({ code: s.importViewCode }))),
  startBy('impview'),
  by('impview', q('databaseImports:latest', (s) => ({ databaseId: s.importDb }))),
  own(m('rooms:createCode', (s) => ({ workspaceId: s.importWs }), 'importCode')),
  signIn('imppeer'),
  other(m('rooms:enter', (s) => ({ code: s.importCode.display }))),
  other(q('databaseImports:get', (s) => ({ importId: s.importJob }))),
  other(m('databaseImports:addChunk', (s) => ({ importId: s.importJob, offset: 0, records: [['x']] }))),
  other(m('databaseImports:run', (s) => ({ importId: s.importJob }))),
  other(m('databaseImports:cancel', (s) => ({ importId: s.importJob }))),
  other(q('databaseImports:latest', (s) => ({ databaseId: s.importDb }))),
  upload(0, [], { extra: true }),
  run(), jobs(), get(), latest(), run(),
  upload(0, []), cancel(), get(),
  // Key updates plus one new mapped property.
  start({ keyProperty: 'email', columns: ['title', 'email', 'number', 'notes'], newProperties: newNote }, 'importJob'),
  upload(0, [['Changed', 'one@example.com', '2', 'note'], ['Three', 'three@example.com', '3', 'new']]),
  run(), jobs(), get(),
  own(q('databases:view', (s) => ({ databaseId: s.importDb, request: { limit: 50 } }))),
  // A null character in the key now refuses the chunk before storage. Retrying the same offset
  // with a clean key still updates the existing row. An ordinary title can carry U+0000.
  own(m('databases:rowsAdd', (s) => ({ databaseId: s.importDb, rows: [{ title: 'Clean key', notes: 'ab' }], batchId: 'clean-key' }))),
  start({ total: 1, columns: ['title', 'notes'], keyProperty: 'notes', batchId: 'nul-key' }, 'importJob'),
  upload(0, [['U\0pdated clean key', 'a\0b']]),
  upload(0, [['U\0pdated clean key', 'ab']]),
  run(), jobs(), get(),
  own(q('databases:view', (s) => ({ databaseId: s.importDb, request: { limit: 50 } }))),
  // Check pass collects errors and writes no rows, even though the first chunk is valid.
  start({}, 'importJob'),
  upload(0, [['Fine', 'fine@example.com', '1']]),
  upload(1, [['Bad', 'bad@example.com', 'abc']]), run(), jobs(), get(), latest(),
  // A key matches two existing rows: checking succeeds, writing fails in addFor.
  own(m('databases:rowsAdd', (s) => ({ databaseId: s.importDb, rows: [
    { title: 'Duplicate one', email: 'duplicate@example.com' }, { title: 'Duplicate two', email: 'duplicate@example.com' },
  ] }))),
  start({ total: 1, keyProperty: 'email' }, 'importJob'),
  upload(0, [['Duplicate three', 'duplicate@example.com', '1']]), run(), jobs(), get(),
  // Cancellation drops uploads, run is then a no-op and a fresh job is accepted.
  start({}, 'importJob'), upload(0, [['Cancelled']]), cancel(), get(), run(), cancel(),
  start({}, 'importJob'), cancel(),
  own(q('databaseImports:get', (s) => ({ importId: s.importDb }))),
  own(q('databaseImports:latest', (s) => ({ databaseId: s.importDb, extra: 1 }))),
  own(m('databaseImports:cancel', (s) => ({ importId: s.importJob, extra: 1 }))),

  // A finished import, ordinary rows and an import that fails after writing its first chunk share one
  // batch. Undo of that batch takes back what nothing changed since.
  start({ total: 1, columns: ['title'], batchId: 'shared-batch' }, 'sharedComplete'),
  own(m('databaseImports:addChunk', (s) => ({ importId: s.sharedComplete, offset: 0, records: [['Earlier shared import']] }))),
  own(m('databaseImports:run', (s) => ({ importId: s.sharedComplete }))), jobs(),
  own(m('databases:rowsAdd', (s) => ({ databaseId: s.importDb, batchId: 'shared-batch', rows: [
    { title: 'Ordinary shared row' }, { title: 'Duplicate title' }, { title: 'Duplicate title' },
  ] }))),
  start({ total: 2, columns: ['title', 'number'], keyProperty: 'title', batchId: 'shared-batch' }, 'sharedFailed'),
  own(m('databaseImports:addChunk', (s) => ({ importId: s.sharedFailed, offset: 0, records: [['Partial shared import', '1']] }))),
  own(m('databaseImports:addChunk', (s) => ({ importId: s.sharedFailed, offset: 1, records: [['Duplicate title', '2']] }))),
  own(m('databaseImports:run', (s) => ({ importId: s.sharedFailed }))), jobs(),
  own(q('databaseImports:get', (s) => ({ importId: s.sharedFailed }))),
  own(m('databases:undo', (s) => ({ databaseId: s.importDb, batchId: 'shared-batch', undoId: 'undo-shared-batch' }))),
  own(q('databases:view', (s) => ({ databaseId: s.importDb, request: { limit: 50 } }))),
  // process maps the columns against the properties as they stand: a property removed after start
  // leaves its column out.
  own(m('databases:create', (s) => ({ workspaceId: s.importWs, name: 'Removed mapping', properties: [
    { id: 'title', name: 'Name', type: 'title' }, { id: 'note', name: 'Note', type: 'text' },
  ] }), 'mappingDb')),
  own(m('databaseImports:start', (s) => ({ databaseId: s.mappingDb, batchId: 'lost-mapping', total: 1, columns: ['title', 'note'], newProperties: [] }), 'mappingJob')),
  own(m('databaseImports:addChunk', (s) => ({ importId: s.mappingJob, offset: 0, records: [['Lost column', 'Left out']] }))),
  own(m('databases:properties', (s) => ({ databaseId: s.mappingDb, properties: [{ id: 'title', name: 'Name', type: 'title' }] }))),
  own(m('databaseImports:run', (s) => ({ importId: s.mappingJob }))), jobs(),
  own(q('databaseImports:get', (s) => ({ importId: s.mappingJob }))),
  own(q('databases:view', (s) => ({ databaseId: s.mappingDb, request: {} }))),
  // A mapped property converted to an automatic one after start: its column is skipped and the row
  // gets its creation time (databases.ts automaticValues), so the property has the harness's clock name.
  own(m('databases:create', (s) => ({ workspaceId: s.importWs, name: 'Automatic mapping', properties: [
    { id: 'title', name: 'Name', type: 'title' }, { id: 'createdAt', name: 'Note', type: 'text' },
  ] }), 'automaticDb')),
  own(m('databaseImports:start', (s) => ({ databaseId: s.automaticDb, batchId: 'automatic-map', total: 1, columns: ['title', 'createdAt'], newProperties: [] }), 'automaticJob')),
  own(m('databaseImports:addChunk', (s) => ({ importId: s.automaticJob, offset: 0, records: [['Made automatic', 'Left out']] }))),
  own(m('databases:convertProperty', (s) => ({ databaseId: s.automaticDb, property: { id: 'createdAt', name: 'Note', type: 'created_time' }, batchId: 'make-automatic' }))),
  own(m('databaseImports:run', (s) => ({ importId: s.automaticJob }))), jobs(),
  own(q('databaseImports:get', (s) => ({ importId: s.automaticJob }))),
  own(q('databases:view', (s) => ({ databaseId: s.automaticDb, request: {} }))),
];
