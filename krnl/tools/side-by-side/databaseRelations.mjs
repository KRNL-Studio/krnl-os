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
