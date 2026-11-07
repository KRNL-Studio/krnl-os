/* databaseRelations: the databases a relation may link to, and a page of a database's rows for a
   picker. The core has no databases:create yet (the next unit of KOB-187 ports
   hub/convex/databases.ts), so these are the calls about a database that is not there, and the bad
   arguments. What the two queries answer about a real database is checked against today's code by
   database_relations.rs's oracle test. */

import { by, missing, q, signIn } from './lib.mjs';

const NO_DATABASE = missing(10110);

export default [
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
];
