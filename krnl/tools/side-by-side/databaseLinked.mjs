/* databaseLinked.ts: picker and open, each status and refusal, on this script's own workspace,
   database, page and views. lko owns it; lkv has view access; lkx has no membership.
   The existing Rust checkLinkedBlocks and describe ports still stop at database references.
   Their write/export paths are left out here and recorded as blocked in database_linked/tests.rs.
   A null config is also left out: the existing cleanConfig port accepts it instead of throwing.
   No timed lease expiry is compared. Calendar/timeline answers use today's UTC day on both sides. */
import { by, jobs, m, missing, q, signIn } from './lib.mjs';

const owner = (step) => by('lko', step);
const viewer = (step) => by('lkv', step);
const outside = (step) => by('lkx', step);
const NO_DB = missing(10110);
const NO_VIEW = missing(10112);
const NO_DOC = missing(10005);
const properties = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'amount', name: 'Amount', type: 'number' },
  { id: 'date', name: 'Date', type: 'date' },
  { id: 'end', name: 'End', type: 'date' },
  { id: 'score', name: 'Score', type: 'formula', settings: { formula: { expression: 'prop("Amount") * 2', resultType: 'number' } } },
];
const open = (more = () => ({})) => q('databaseLinked:open', (s) => ({
  docId: s.linkedDoc, databaseId: s.linkedDb, viewId: s.linkedView, config: {}, ...more(s),
}));
const picker = () => q('databaseLinked:picker', (s) => ({ workspaceId: s.linkedWs }));
const computed = { sorts: [{ propertyId: 'score', direction: 'desc' }] };

export default [
  signIn('lko'),
  owner(m('workspaces:create', () => ({ name: 'Linked views' }), 'linkedWs')),
  owner(m('databases:create', (s) => ({ workspaceId: s.linkedWs, name: 'Linked pipeline', properties }), 'linkedDb')),
  owner(q('databases:get', (s) => ({ databaseId: s.linkedDb }), 'linkedView', (v) => v.views[0]._id)),
  owner(m('databases:rowsAdd', (s) => ({ databaseId: s.linkedDb, batchId: 'linked-rows', rows: [{ title: 'Acme', amount: 2 }, { title: 'Bee', amount: 9 }] }))),
  owner(m('docs:create', (s) => ({ workspaceId: s.linkedWs, title: 'Linked dashboard' }), 'linkedDoc')),
  jobs(),
  owner(picker()),
  owner(open()),
  owner(open(() => ({ config: { filters: { propertyId: 'title', op: 'equals', value: 'Acme' }, visibleProperties: ['title'] } }))),
  // Removed properties are cleaned before config validation.
  owner(open(() => ({ config: { filters: { propertyId: 'removed', op: 'equals', value: 'X' }, visibleProperties: ['removed', 'title'], widths: { removed: 100, title: 200 } } }))),
  owner(open(() => ({ config: computed }))), // ready, without initial until the SQL keys exist
  owner(m('databases:prepareView', (s) => ({ databaseId: s.linkedDb, request: computed }))),
  owner(open(() => ({ config: computed }))),
  owner(q('databases:get', (s) => ({ databaseId: s.linkedDb }))), // source config is still empty
  ...['calendar', 'timeline', 'list'].flatMap((type) => [
    owner(m('databases:saveView', (s) => ({ databaseId: s.linkedDb, name: `Linked ${type}`, type, config: {} }), `linked${type}`)),
    owner(open((s) => ({ viewId: s[`linked${type}`], config: { settings: { dateProperty: 'date', endDateProperty: 'end', calendarMode: 'week' } } }))),
  ]),

  // Source checks precede the view and config checks; view checks precede config.
  owner(open(() => ({ databaseId: NO_DB, viewId: NO_VIEW, config: { sorts: 'bad' } }))),
  owner(open(() => ({ viewId: NO_VIEW, config: { sorts: 'bad' } }))),
  ...[{ sorts: 'bad' }, { today: 'bad' }, { filters: { op: 'and', filters: null } }, { settings: { calendarMode: 'bad' } }].map((config) => owner(open(() => ({ config })))),
  owner(m('databases:create', (s) => ({ workspaceId: s.linkedWs, name: 'Other linked source' }), 'linkedOtherDb')),
  owner(q('databases:get', (s) => ({ databaseId: s.linkedOtherDb }), 'linkedOtherView', (v) => v.views[0]._id)),
  owner(open((s) => ({ viewId: s.linkedOtherView }))),
  m('databases:create', (s) => ({ workspaceId: s.ws2, name: 'Linked foreign source' }), 'linkedForeign'),
  owner(open((s) => ({ databaseId: s.linkedForeign }))),
  owner(open(() => ({ docId: NO_DOC, databaseId: NO_DB }))),
  owner(q('databaseLinked:picker', (s) => ({ workspaceId: s.linkedDb }))),
  owner(q('databaseLinked:picker', (s) => ({ workspaceId: s.linkedWs, extra: true }))),
  owner(open(() => ({ extra: true }))),
  owner(open((s) => ({ docId: s.linkedDb }))),
  owner(open((s) => ({ databaseId: s.linkedDoc }))),
  owner(open((s) => ({ viewId: s.linkedDb }))),
  owner(q('databaseLinked:open', (s) => ({ docId: s.linkedDoc, databaseId: s.linkedDb, viewId: s.linkedView }))),

  owner(m('rooms:createCode', (s) => ({ workspaceId: s.linkedWs, perms: { chat: 'none', issues: 'none', docs: 'view', boards: 'none', agents: 'none' } }), 'linkedCode', (v) => v.display)),
  signIn('lkv'),
  viewer(m('rooms:enter', (s) => ({ code: s.linkedCode }))),
  viewer(open()),
  viewer(picker()),
  viewer(m('databases:saveView', (s) => ({ databaseId: s.linkedDb, name: 'My linked leads', type: 'table', visibility: 'personal', config: {} }), 'linkedPersonal')),
  viewer(open((s) => ({ viewId: s.linkedPersonal }))),
  owner(open((s) => ({ viewId: s.linkedPersonal, config: { sorts: 'bad' } }))),
  owner(picker()),
  viewer(picker()),
  viewer(m('databases:deleteView', (s) => ({ databaseId: s.linkedDb, viewId: s.linkedPersonal }))),
  viewer(open((s) => ({ viewId: s.linkedPersonal }))),
  signIn('lkx'),
  outside(picker()),
  outside(open()),

  owner(m('projects:create', (s) => ({ workspaceId: s.linkedWs, name: 'Linked private' }), 'linkedProject')),
  owner(m('folders:create', (s) => ({ projectId: s.linkedProject, name: 'Linked private' }), 'linkedFolder')),
  owner(m('databases:create', (s) => ({ workspaceId: s.linkedWs, projectId: s.linkedProject, folderId: s.linkedFolder, name: 'Linked restricted' }), 'linkedRestricted')),
  owner(q('databases:get', (s) => ({ databaseId: s.linkedRestricted }), 'linkedRestrictedView', (v) => v.views[0]._id)),
  viewer(open((s) => ({ databaseId: s.linkedRestricted, viewId: s.linkedRestrictedView }))),
  owner(m('folders:setAccess', (s) => ({ folderId: s.linkedFolder, members: [] }))),
  viewer(open((s) => ({ databaseId: s.linkedRestricted, viewId: s.linkedRestrictedView }))),
  viewer(picker()),
  owner(m('docs:create', (s) => ({ workspaceId: s.linkedWs, projectId: s.linkedProject, folderId: s.linkedFolder, title: 'Linked private page' }), 'linkedPrivateDoc')),
  jobs(),
  viewer(open((s) => ({ docId: s.linkedPrivateDoc }))),
  owner(m('databases:properties', (s) => ({ databaseId: s.linkedDb, properties: [
    ...properties,
    { id: 'rel', name: 'Private relation', type: 'relation', settings: { relation: { databaseId: s.linkedRestricted } } },
    { id: 'count', name: 'Count', type: 'rollup', settings: { rollup: { relationId: 'rel', operation: 'count' } } },
  ] }))),
  viewer(open(() => ({ config: { sorts: [{ propertyId: 'count', direction: 'asc' }] } }))),
];
