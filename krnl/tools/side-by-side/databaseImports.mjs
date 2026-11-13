/* databaseImports.ts: all six public functions, upload/replay/order/limits, owner-only access,
   mapped properties, two-pass failures, key updates and a write-time duplicate-key failure.
   Own people/workspace/project/databases/state; jobs() settles the action before reading endings.
   Seeds equivalent parsed records and mapped properties: raw CSV/PapaParse, inference and client
   importMapping are outside this server port. The 40-second worker reschedule branch is implemented
   but not exercised here or by Rust tests. Internal process/stop, stale timers, 50-row scan budget,
   100-error cap, member removal between steps, mid-write cancellation,
   process rollback, template file copying, partial committed chunks, malformed carried members and
   cleanup past 101 chunks need controlled storage/time and are covered in local regression tests.
   Native interrupted-worker recovery differs from hosted restart recovery and is tested by reopening
   the native store, not by this harness. Failed-import Undo needs separate visible UI verification.
   Fresh NUL record/key storage, shared-batch scoped Undo and mapped-property removal before checking
   are exercised below through public calls. Between-commit removal and native legacy collisions need
   the controlled regression fixtures; hosted JSONB cannot carry raw legacy NUL names/keys.
   Non-BMP character limits use direct Rust calls
   so HTTP byte limits do not intercept them. No sleeps or direct internal calls here. */
import { by, jobs, m, mayFail, missing, q, signIn } from './lib.mjs';
const own = (step) => by('importer', step);
const other = (step) => by('imppeer', step);
const start = (patch = {}, keep) => own(m('databaseImports:start', (s) => ({
  databaseId: s.importDb, batchId: 'import-batch', total: 2,
  columns: ['title', 'email', 'number'], newProperties: [], ...patch,
}), keep));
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
  mayFail(start({}, 'importJob')),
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
  mayFail(start({ keyProperty: 'email', columns: ['title', 'email', 'number', 'notes'], newProperties: newNote }, 'importJob')),
  upload(0, [['Changed', 'one@example.com', '2', 'note'], ['Three', 'three@example.com', '3', 'new']]),
  run(), jobs(), get(),
  own(q('databases:view', (s) => ({ databaseId: s.importDb, request: { limit: 50 } }))),
  // Fresh staging must clean a key before the worker looks it up, without adding a duplicate.
  own(m('databases:rowsAdd', (s) => ({ databaseId: s.importDb, rows: [{ title: 'Clean key', notes: 'ab' }], batchId: 'clean-key' }))),
  mayFail(start({ total: 1, columns: ['title', 'notes'], keyProperty: 'notes', batchId: 'fresh-nul-key' }, 'importJob')),
  upload(0, [['U\0pdated clean key', 'a\0b']]),
  run(), jobs(), get(),
  own(q('databases:view', (s) => ({ databaseId: s.importDb, request: { limit: 50 } }))),
  // Check pass collects errors and writes no rows, even though the first chunk is valid.
  mayFail(start({}, 'importJob')),
  upload(0, [['Fine', 'fine@example.com', '1']]),
  upload(1, [['Bad', 'bad@example.com', 'abc']]), run(), jobs(), get(), latest(),
  // A key matches two existing rows: checking succeeds, writing fails in addFor.
  own(m('databases:rowsAdd', (s) => ({ databaseId: s.importDb, rows: [
    { title: 'Duplicate one', email: 'duplicate@example.com' }, { title: 'Duplicate two', email: 'duplicate@example.com' },
  ] }))),
  mayFail(start({ total: 1, keyProperty: 'email' }, 'importJob')),
  upload(0, [['Duplicate three', 'duplicate@example.com', '1']]), run(), jobs(), get(),
  // Cancellation drops uploads, run is then a no-op and a fresh job is accepted.
  mayFail(start({}, 'importJob')), upload(0, [['Cancelled']]), cancel(), get(), run(), cancel(),
  mayFail(start({}, 'importJob')), cancel(),
  own(q('databaseImports:get', (s) => ({ importId: s.importDb }))),
  own(q('databaseImports:latest', (s) => ({ databaseId: s.importDb, extra: 1 }))),
  own(m('databaseImports:cancel', (s) => ({ importId: s.importJob, extra: 1 }))),

  // A completed import and ordinary writes may reuse the same caller-supplied batch.
  mayFail(start({ total: 1, columns: ['title'], batchId: 'shared-scope' }, 'sharedComplete')),
  own(m('databaseImports:addChunk', (s) => ({ importId: s.sharedComplete, offset: 0, records: [['Earlier shared import']] }))),
  own(m('databaseImports:run', (s) => ({ importId: s.sharedComplete }))), jobs(),
  own(m('databases:rowsAdd', (s) => ({ databaseId: s.importDb, batchId: 'shared-scope', rows: [
    { title: 'Ordinary shared row' }, { title: 'Scope duplicate' }, { title: 'Scope duplicate' },
  ] }))),
  mayFail(start({ total: 2, columns: ['title', 'number'], keyProperty: 'title', batchId: 'shared-scope' }, 'sharedFailed')),
  own(m('databaseImports:addChunk', (s) => ({ importId: s.sharedFailed, offset: 0, records: [['Partial shared import', '1']] }))),
  own(m('databaseImports:addChunk', (s) => ({ importId: s.sharedFailed, offset: 1, records: [['Scope duplicate', '2']] }))),
  own(m('databaseImports:run', (s) => ({ importId: s.sharedFailed }))), jobs(),
  own(q('databaseImports:get', (s) => ({ importId: s.sharedFailed }))),
  other(m('databases:undo', (s) => ({ databaseId: s.importDb, batchId: 'shared-scope', undoId: 'foreign-scope', importId: s.sharedFailed }))),
  own(m('databases:undo', (s) => ({ databaseId: s.importDb, batchId: 'wrong-scope', undoId: 'wrong-scope', importId: s.sharedFailed }))),
  // Scoped Undo refuses identities already used by ordinary work or by the source batch.
  ...['', 'shared-scope', 'clean-key'].map((undoId) => own(m('databases:undo', (s) => ({ databaseId: s.importDb, batchId: 'shared-scope', undoId, importId: s.sharedFailed })))),
  own(m('databases:undo', (s) => ({ databaseId: s.importDb, batchId: 'shared-scope', undoId: 'undo-shared-import', importId: s.sharedFailed }))),
  own(q('databases:view', (s) => ({ databaseId: s.importDb, request: { limit: 50 } }))),
  own(m('databases:undo', (s) => ({ databaseId: s.importDb, batchId: 'shared-scope', undoId: 'retry-shared-import', importId: s.sharedFailed }))),
  // The ordinary API retains its established batch grouping after the scoped action.
  own(m('databases:undo', (s) => ({ databaseId: s.importDb, batchId: 'shared-scope', undoId: 'generic-shared' }))),
  own(q('databases:view', (s) => ({ databaseId: s.importDb, request: { limit: 50 } }))),
  own(m('databases:create', (s) => ({ workspaceId: s.importWs, name: 'Removed mapping', properties: [
    { id: 'title', name: 'Name', type: 'title' }, { id: 'note', name: 'Note', type: 'text' },
  ] }), 'mappingDb')),
  own(m('databaseImports:start', (s) => ({ databaseId: s.mappingDb, batchId: 'lost-mapping', total: 1, columns: ['title', 'note'], newProperties: [] }), 'mappingJob')),
  own(m('databaseImports:addChunk', (s) => ({ importId: s.mappingJob, offset: 0, records: [['Lost column', 'Do not omit']] }))),
  own(m('databases:properties', (s) => ({ databaseId: s.mappingDb, properties: [{ id: 'title', name: 'Name', type: 'title' }] }))),
  own(m('databaseImports:run', (s) => ({ importId: s.mappingJob }))), jobs(),
  own(q('databaseImports:get', (s) => ({ importId: s.mappingJob }))),
  own(q('databases:view', (s) => ({ databaseId: s.mappingDb, request: {} }))),
  // A mapped ID that still exists must also remain importable after a public conversion.
  own(m('databases:create', (s) => ({ workspaceId: s.importWs, name: 'Automatic mapping', properties: [
    { id: 'title', name: 'Name', type: 'title' }, { id: 'note', name: 'Note', type: 'text' },
  ] }), 'automaticDb')),
  own(m('databaseImports:start', (s) => ({ databaseId: s.automaticDb, batchId: 'automatic-map', total: 1, columns: ['title', 'note'], newProperties: [] }), 'automaticJob')),
  own(m('databaseImports:addChunk', (s) => ({ importId: s.automaticJob, offset: 0, records: [['Keep the column', 'Do not omit']] }))),
  own(m('databases:convertProperty', (s) => ({ databaseId: s.automaticDb, property: { id: 'note', name: 'Note', type: 'created_time' }, batchId: 'make-automatic' }))),
  own(m('databaseImports:run', (s) => ({ importId: s.automaticJob }))), jobs(),
  own(q('databaseImports:get', (s) => ({ importId: s.automaticJob }))),
  own(q('databases:view', (s) => ({ databaseId: s.automaticDb, request: {} }))),
];
