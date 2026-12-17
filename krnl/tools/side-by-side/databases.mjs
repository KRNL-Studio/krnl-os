/* databases: making a database, adding, editing, finding and undoing its rows, its views, a schema
   change and a property conversion, a row's page, and the refusals. A second member is shut out of a
   database in a restricted folder, and someone in no workspace reaches none of it.

   Every call that would make a batch id of its own is given one, since a random id differs on each
   side. A row's cells are written with their keys in alphabetical order: the core keeps an object's
   keys sorted, so a multi-cell edit is recorded in key order (see databases.rs), and these edits are
   written so both orders are the same. Templates are left out: the core has no databaseTemplates
   table yet. setup.mjs makes the projects used here. */

import { by, m, missing, NO_FOLDER, NO_PROJECT, q, signIn } from './lib.mjs';

const NO_DATABASE = missing(10110);
const NO_ROW = missing(10111);

const leads = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'amount', name: 'Amount', type: 'number', settings: { min: 0 } },
  {
    id: 'status',
    name: 'Status',
    type: 'status',
    settings: {
      options: [
        { id: 'new', name: 'New', color: 'blue', group: 'todo' },
        { id: 'done', name: 'Done', color: 'green', group: 'done' },
      ],
    },
  },
  { id: 'text', name: 'Notes', type: 'text' },
  { id: 'unique', name: 'ID', type: 'unique_id', settings: { prefix: 'LEAD-' } },
];

const on = (kind, path, args, keep, pick) =>
  (kind === 'q' ? q : m)(path, (s) => ({ databaseId: s.db, ...args(s) }), keep, pick);
const view = (request) => on('q', 'databases:view', () => ({ request }));
const row = (key) => on('q', 'databases:row', (s) => ({ rowId: s[key] }));
const history = (key) => on('q', 'databases:history', (s) => ({ rowId: s[key] }));

/** Making a database and filling it. */
function making() {
  return [
    m('databases:create', (s) => ({ workspaceId: s.ws, name: '  Leads  ', properties: leads }), 'db'),
    m('databases:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'Launch tasks' }), 'tasks'),
    q('databases:list', (s) => ({ workspaceId: s.ws })),
    q('databases:list', (s) => ({ workspaceId: s.ws, projectId: s.project })),
    on('q', 'databases:get', () => ({})),
    on('m', 'databases:rowsAdd', () => ({
      batchId: 'add-1',
      rows: [
        { amount: 2, status: 'new', text: 'quoted', title: 'Acme' },
        { amount: 10, status: 'done', title: 'Bee' },
        { amount: 20, status: 'new', title: 'Cat' },
      ],
    }), 'added'),
    on('q', 'databases:get', () => ({}), 'acme', (v, s) => {
      s.bee = s.added.ids[1];
      s.cat = s.added.ids[2];
      return s.added.ids[0];
    }),
    // A key property updates the row with the same title.
    on('m', 'databases:rowsAdd', () => ({ batchId: 'upsert-1', keyProperty: 'title', rows: [{ amount: 5, title: 'Acme' }, { title: 'Dog' }] })),
    // Refused: a number under the minimum, a forged unique id, an unknown property, no rows, a missing key property.
    on('m', 'databases:rowsAdd', () => ({ batchId: 'bad-1', rows: [{ amount: -1, title: 'Bad' }] })),
    on('m', 'databases:rowsAdd', () => ({ batchId: 'bad-2', rows: [{ title: 'Bad', unique: 'FORGED' }] })),
    on('m', 'databases:rowsAdd', () => ({ batchId: 'bad-3', rows: [{ nothing: 1, title: 'Bad' }] })),
    on('m', 'databases:rowsAdd', () => ({ batchId: 'bad-4', rows: [] })),
    on('m', 'databases:rowsAdd', () => ({ batchId: 'bad-5', keyProperty: 'missing', rows: [{ title: 'Bad' }] })),
    m('databases:rowsAdd', () => ({ databaseId: NO_DATABASE, rows: [{ title: 'Lost' }] })),
    m('databases:create', (s) => ({ workspaceId: s.ws, name: '   ' })),
    m('databases:create', (s) => ({ workspaceId: s.ws, name: 'Bad id', properties: [{ id: "x');drop", name: 'Title', type: 'title' }] })),
    m('databases:create', (s) => ({ workspaceId: s.ws, projectId: NO_PROJECT, name: 'Lost' })),
    m('databases:create', (s) => ({ workspaceId: s.ws, projectId: s.project, folderId: NO_FOLDER, name: 'Lost' })),
    m('databases:create', (s) => ({ workspaceId: s.ws, name: 'Extra', colour: 'red' })),
  ];
}

/** Finding rows: filters, sorts, groups, totals and search. */
function finding() {
  return [
    view({}),
    view({
      filters: {
        op: 'or',
        filters: [
          { propertyId: 'status', op: 'equals', value: 'new' },
          { op: 'and', filters: [{ propertyId: 'amount', op: 'gte', value: 10 }, { propertyId: 'amount', op: 'lt', value: 20 }] },
        ],
      },
      sorts: [{ propertyId: 'amount', direction: 'desc' }],
      groupBy: 'status',
      totals: { amount: 'sum' },
    }),
    // A page, and the next one by its cursor.
    on('q', 'databases:view', () => ({ request: { sorts: [{ propertyId: 'amount', direction: 'desc' }], limit: 2 } }), 'firstPage', (v) => v.cursor),
    on('q', 'databases:view', (s) => ({ request: { sorts: [{ propertyId: 'amount', direction: 'desc' }], limit: 2, cursor: s.firstPage } })),
    on('q', 'databases:view', () => ({ request: { limit: 2, cursor: 'not a cursor' } })),
    view({ search: 'quot' }),
    view({ sorts: [{ propertyId: 'amount', direction: 'asc' }] }),
    view({ filters: { propertyId: 'nothing', op: 'equals', value: 1 } }),
    row('acme'),
    on('q', 'databases:row', () => ({ rowId: NO_ROW })),
    on('q', 'databases:optionUsage', () => ({ propertyId: 'status' })),
    on('q', 'databases:optionUsage', () => ({ propertyId: 'title' })),
    on('q', 'databases:changedRows', (s) => ({ rowIds: [s.acme, s.bee], request: { sorts: [{ propertyId: 'amount', direction: 'asc' }] } })),
    on('q', 'databases:open', () => ({})),
    q('databases:view', () => ({ databaseId: NO_DATABASE, request: {} })),
    q('databases:get', (s) => ({ databaseId: s.project })),
    // An unknown and a malformed id, as a database or row page asks with a link (kernel-ui-spec 3.18).
    q('databases:open', () => ({ databaseId: NO_DATABASE })),
    q('databases:open', () => ({ databaseId: 'not-an-id' })),
    q('databases:get', () => ({ databaseId: NO_DATABASE })),
    q('databases:get', () => ({ databaseId: 'not-an-id' })),
    q('databases:row', () => ({ databaseId: NO_DATABASE, rowId: NO_ROW })),
    on('q', 'databases:row', () => ({ rowId: 'not-an-id' })),
    on('q', 'databases:row', () => ({ rowId: NO_DATABASE })),
  ];
}

/** Editing cells, its history, and undo. */
function editing() {
  return [
    on('m', 'databases:rowsUpdate', (s) => ({ batchId: 'edit-1', edits: [{ rowId: s.acme, values: { amount: 7, text: 'Agent quote' } }] })),
    on('m', 'databases:rowsUpdate', (s) => ({ batchId: 'edit-2', edits: [{ rowId: s.acme, values: { amount: 9 } }] })),
    on('m', 'databases:rowsUpdate', (s) => ({ batchId: 'edit-3', edits: [{ rowId: s.bee, values: {}, order: 5 }] })),
    // Refused, and the whole batch with it.
    on('m', 'databases:rowsUpdate', (s) => ({
      batchId: 'edit-bad',
      edits: [{ rowId: s.acme, values: { amount: 100 } }, { rowId: s.acme, values: { status: 'invalid' } }],
    })),
    on('m', 'databases:rowsUpdate', () => ({ batchId: 'edit-lost', edits: [{ rowId: NO_ROW, values: { amount: 1 } }] })),
    on('m', 'databases:rowsUpdate', (s) => ({ batchId: 'edit-total', edits: [{ rowId: s.acme, values: { unique: 'LEAD-9' } }] })),
    row('acme'),
    history('acme'),
    history('bee'),
    on('m', 'databases:undo', () => ({ batchId: 'edit-1', undoId: 'undo-1' })),
    on('m', 'databases:undo', () => ({ batchId: 'edit-1', undoId: 'undo-1 again' })),
    on('m', 'databases:undo', () => ({ batchId: 'nothing', undoId: 'undo-nothing' })),
    row('acme'),
    history('acme'),
    // Archiving a row, and undoing that.
    on('m', 'databases:rowsUpdate', (s) => ({ batchId: 'archive-1', edits: [{ rowId: s.cat, values: {}, archived: true }] })),
    view({}),
    on('m', 'databases:undo', () => ({ batchId: 'archive-1', undoId: 'undo-archive' })),
    view({}),
    // Undoing a creation.
    on('m', 'databases:rowsAdd', () => ({ batchId: 'add-2', rows: [{ title: 'Gone soon' }, { title: 'Also gone' }] })),
    on('m', 'databases:undo', () => ({ batchId: 'add-2', undoId: 'undo-add' })),
    on('q', 'databases:get', () => ({})),
  ];
}

/** Views: saving, changing and deleting them. */
function views() {
  return [
    on('m', 'databases:saveView', () => ({
      name: 'Big ones',
      type: 'table',
      config: { filters: { propertyId: 'amount', op: 'gt', value: 5 }, totals: { amount: 'sum' } },
    }), 'bigView'),
    on('m', 'databases:saveView', (s) => ({ viewId: s.bigView, name: '  Bigger ones ', type: 'board', config: { groupBy: 'status' } })),
    on('m', 'databases:saveView', () => ({ name: 'Mine', type: 'list', visibility: 'personal', config: {} }), 'mine'),
    on('m', 'databases:saveView', () => ({ name: 'Bad', type: 'chart', config: {} })),
    on('m', 'databases:saveView', () => ({ name: 'Bad', type: 'table', config: { sorts: [{ propertyId: 'nothing', direction: 'asc' }] } })),
    on('m', 'databases:saveView', () => ({ name: '', type: 'table', config: {} })),
    on('m', 'databases:prepareView', () => ({ request: { sorts: [{ propertyId: 'amount', direction: 'asc' }] } })),
    on('m', 'databases:deleteView', (s) => ({ viewId: s.mine })),
    on('m', 'databases:deleteView', (s) => ({ viewId: s.mine })),
    on('q', 'databases:get', () => ({})),
    on('m', 'databases:update', () => ({ name: ' Leads and more ', icon: '🎯', description: 'Who we talk to' })),
    on('m', 'databases:update', () => ({ name: '' })),
    on('m', 'databases:update', () => ({ icon: 'x'.repeat(40) })),
    on('q', 'databases:get', () => ({})),
  ];
}

/** A schema change and a conversion. */
function schema() {
  return [
    on('m', 'databases:properties', () => ({
      properties: [
        ...leads,
        { id: 'tags', name: 'Tags', type: 'multi_select', settings: { options: [{ id: 'design', name: 'Design', color: 'blue' }, { id: 'ops', name: 'Ops', color: 'green' }] } },
        { id: 'label', name: 'Label', type: 'formula', settings: { formula: { expression: 'format(prop("Status")) + "!"', resultType: 'text' } } },
      ],
    })),
    on('m', 'databases:rowsUpdate', (s) => ({ batchId: 'tag-1', edits: [{ rowId: s.acme, values: { tags: ['design', 'ops'] } }] })),
    view({ sorts: [{ propertyId: 'title', direction: 'asc' }] }),
    on('q', 'databases:optionUsage', () => ({ propertyId: 'tags' })),
    // Removing an option clears it from the rows.
    on('m', 'databases:properties', () => ({
      properties: [
        ...leads.filter((p) => p.id !== 'status'),
        { ...leads[2], settings: { options: [leads[2].settings.options[1]] } },
        { id: 'tags', name: 'Tags', type: 'multi_select', settings: { options: [{ id: 'ops', name: 'Ops', color: 'green' }] } },
      ],
    })),
    view({ sorts: [{ propertyId: 'title', direction: 'asc' }] }),
    on('m', 'databases:properties', () => ({ properties: [] })),
    on('m', 'databases:properties', () => ({ properties: [{ id: 'title', name: 'Name', type: 'title' }, { id: 'title', name: 'Again', type: 'text' }] })),
    // Converting the notes to numbers clears what is not one.
    on('m', 'databases:convertProperty', () => ({ property: { id: 'text', name: 'Notes', type: 'number' }, batchId: 'convert-1' })),
    view({ sorts: [{ propertyId: 'title', direction: 'asc' }] }),
    history('acme'),
    on('m', 'databases:convertProperty', () => ({ property: { id: 'nothing', name: 'Nothing', type: 'number' }, batchId: 'convert-2' })),
    on('m', 'databases:cancelConversion', () => ({})),
    on('q', 'databases:get', () => ({})),
  ];
}

/** A row's page. */
function pages() {
  return [
    on('m', 'databases:ensurePage', (s) => ({ rowId: s.acme }), 'acmePage'),
    on('m', 'databases:ensurePage', (s) => ({ rowId: s.acme })),
    q('docs:get', (s) => ({ docId: s.acmePage })),
    on('m', 'databases:rowsUpdate', (s) => ({ batchId: 'rename-1', edits: [{ rowId: s.acme, values: { title: 'Acme Ltd' } }] })),
    on('m', 'databases:rowsUpdate', (s) => ({ batchId: 'rename-unchanged', edits: [{ rowId: s.acme, values: { title: 'Acme Ltd' } }] })),
    q('docs:get', (s) => ({ docId: s.acmePage })),
    on('m', 'databases:ensurePage', () => ({ rowId: NO_ROW })),
    on('m', 'databases:appendFiles', (s) => ({ rowId: s.acme, propertyId: 'title', storageIds: ['x'] })),
    on('m', 'databases:appendFiles', (s) => ({ rowId: s.acme, propertyId: 'tags', storageIds: [] })),
  ];
}

/** Who may: a member shut out of a restricted folder, and someone in no workspace. */
function others() {
  return [
    m('rooms:createCode', (s) => ({ workspaceId: s.ws }), 'code', (v) => v.display),
    signIn('guest'),
    by('guest', m('rooms:enter', (s) => ({ code: s.code }))),
    m('folders:create', (s) => ({ projectId: s.project, name: 'Restricted' }), 'restricted'),
    m('folders:setAccess', (s) => ({ folderId: s.restricted, members: [] })),
    m('databases:create', (s) => ({ workspaceId: s.ws, projectId: s.project, folderId: s.restricted, name: 'Private leads' }), 'secret'),
    by('guest', q('databases:list', (s) => ({ workspaceId: s.ws, projectId: s.project }))),
    by('guest', q('databases:view', (s) => ({ databaseId: s.secret, request: {} }))),
    by('guest', m('databases:saveView', (s) => ({ databaseId: s.secret, name: 'Leak', type: 'table', config: {} }))),
    by('guest', m('databases:create', (s) => ({ workspaceId: s.ws, projectId: s.project, folderId: s.restricted, name: 'No' }))),
    by('guest', q('databases:get', (s) => ({ databaseId: s.db }))),
    signIn('out'),
    by('out', q('databases:list', (s) => ({ workspaceId: s.ws }))),
    by('out', q('databases:get', (s) => ({ databaseId: s.db }))),
    by('out', q('databases:view', (s) => ({ databaseId: s.db, request: {} }))),
    by('out', m('databases:rowsAdd', (s) => ({ databaseId: s.db, rows: [{ title: 'No' }], batchId: 'out-1' }))),
    by('out', m('databases:ensurePage', (s) => ({ databaseId: s.db, rowId: s.acme }))),
  ];
}

// Fresh staged text is cleaned when rows/history are stored, including a repeated existing key.
function stagedText() {
  return [
    m('databases:create', (s) => ({ workspaceId: s.ws, name: 'Staged text', properties: [leads[0], leads[3]] }), 'stagingDb'),
    m('databases:rowsAdd', (s) => ({ databaseId: s.stagingDb, batchId: 'staging-create', rows: [{ title: 'Same', text: 'old' }] }), 'stagingRows'),
    m('databases:rowsAdd', (s) => ({ databaseId: s.stagingDb, batchId: 'staging-fresh', keyProperty: 'title', rows: [{ title: 'Same', text: 'new\0' }, { title: 'Same', text: 'final' }] })),
    m('databases:rowsAdd', (s) => ({ databaseId: s.stagingDb, batchId: 'staging-key-nul', keyProperty: 'title', rows: [{ title: 'Same\0', text: 'fresh' }] })),
    q('databases:row', (s) => ({ databaseId: s.stagingDb, rowId: s.stagingRows.ids[0] })),
    q('databases:history', (s) => ({ databaseId: s.stagingDb, rowId: s.stagingRows.ids[0] })),
  ];
}

export default [...making(), ...finding(), ...editing(), ...views(), ...schema(), ...pages(), ...others(), ...stagedText()];
