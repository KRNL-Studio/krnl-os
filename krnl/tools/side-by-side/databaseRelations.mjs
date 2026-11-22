/* databaseRelations: the databases a relation may link to, and a page of a database's rows for a
   picker, about real databases (made with databases:create), about one that is not there, and with
   bad arguments. A two-way relation is left out: its paired property gets a random id on each side. */

import { by, m, missing, q, signIn } from './lib.mjs';

const NO_DATABASE = missing(10110);

export default [
  m('databases:create', (s) => ({ workspaceId: s.ws, name: 'Companies' }), 'companies'),
  m('databases:rowsAdd', (s) => ({ databaseId: s.companies, batchId: 'companies-1', rows: [{ title: 'Acme' }, { title: 'Acme Two' }, { title: 'Bee' }] })),
  m('databases:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'Leads', properties: [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'company', name: 'Company', type: 'relation', settings: { relation: { databaseId: s.companies, twoWay: false } } },
  ] }), 'leads'),
  q('databaseRelations:targets', (s) => ({ databaseId: s.leads })),
  q('databaseRelations:targets', (s) => ({ databaseId: s.companies })),
  q('databaseRelations:pick', (s) => ({ databaseId: s.companies })),
  q('databaseRelations:pick', (s) => ({ databaseId: s.companies, search: 'acme' })),
  q('databaseRelations:pick', (s) => ({ databaseId: s.companies, search: 'Nothing like it' })),
  m('databases:rowsAdd', (s) => ({ databaseId: s.leads, batchId: 'leads-1', rows: [{ company: ['Acme'], title: 'Lead' }] })),
  q('databases:view', (s) => ({ databaseId: s.leads, request: {} })),
  q('databases:view', (s) => ({ databaseId: s.leads, request: { filters: { propertyId: 'company', op: 'equals', value: ['Acme'] } } })),
  m('folders:create', (s) => ({ projectId: s.project, name: 'Private relation targets' }), 'relationFolder'),
  m('folders:setAccess', (s) => ({ folderId: s.relationFolder, members: [] })),
  m('databases:create', (s) => ({ workspaceId: s.ws, projectId: s.project, folderId: s.relationFolder, name: 'Restricted targets' }), 'relationTarget'),
  m('databases:rowsAdd', (s) => ({ databaseId: s.relationTarget, rows: [{ title: 'Restricted target' }] }), 'relationTargetRow', (v) => v.ids[0]),
  m('databases:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'Open relations', properties: [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'target', name: 'Private target name', type: 'relation', settings: { relation: { databaseId: s.relationTarget, twoWay: false } } },
  ] }), 'relationSource'),
  m('databases:rowsAdd', (s) => ({ databaseId: s.relationSource, rows: [{ title: 'Open source', target: [s.relationTargetRow] }] }), 'relationSourceRow', (v) => v.ids[0]),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws }), 'relationRoom', (v) => v.display),
  signIn('relviewer'),
  by('relviewer', m('rooms:enter', (s) => ({ code: s.relationRoom }))),
  by('relviewer', q('databases:get', (s) => ({ databaseId: s.relationSource }))),
  by('relviewer', q('databases:open', (s) => ({ databaseId: s.relationSource }))),
  by('relviewer', q('databases:changedRows', (s) => ({ databaseId: s.relationSource, rowIds: [s.relationSourceRow], request: {} }))),
  by('relviewer', q('databases:row', (s) => ({ databaseId: s.relationSource, rowId: s.relationSourceRow }))),
  by('relviewer', q('databases:view', (s) => ({ databaseId: s.relationSource, request: { sorts: [{ propertyId: 'target', direction: 'asc' }] } }))),
  q('databaseRelations:targets', () => ({ databaseId: NO_DATABASE })),
  q('databaseRelations:pick', () => ({ databaseId: NO_DATABASE })),
  q('databaseRelations:pick', () => ({ databaseId: NO_DATABASE, search: 'Acme', cursor: 'x' })),
  // Bad arguments.
  q('databaseRelations:targets', (s) => ({ databaseId: s.ws })),
  q('databaseRelations:targets', () => ({})),
  q('databaseRelations:targets', () => ({ databaseId: NO_DATABASE, extra: true })),
  q('databaseRelations:pick', (s) => ({ databaseId: s.project })),
  q('databaseRelations:pick', () => ({ databaseId: NO_DATABASE, search: 7 })),
  q('databaseRelations:pick', () => ({ databaseId: NO_DATABASE, cursor: null })),
  // Someone in no workspace is told the same.
  signIn('out'),
  by('out', q('databaseRelations:targets', () => ({ databaseId: NO_DATABASE }))),
  by('out', q('databaseRelations:pick', () => ({ databaseId: NO_DATABASE }))),
  by('out', q('databaseRelations:targets', (s) => ({ databaseId: s.leads }))),
  by('out', q('databaseRelations:pick', (s) => ({ databaseId: s.companies }))),
];
