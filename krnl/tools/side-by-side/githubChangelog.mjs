/* github:changelog read: no repository configured, missing and unreadable projects, argument refusals.
   Seeded retained release rows and cursor ordering are covered by the native unit tests. No network setup. */

import { by, NO_PROJECT, q, signIn } from './lib.mjs';

const page = (projectId, paginationOpts = { numItems: 20, cursor: null }) => ({ projectId, paginationOpts });

export default [
  q('github:changelog', (s) => page(s.project)),
  q('github:changelog', () => page(NO_PROJECT)),
  q('github:changelog', (s) => page(s.away)),
  q('github:changelog', (s) => page(s.project, { numItems: 0, cursor: null })),
  q('github:changelog', (s) => page(s.project, { numItems: 1, cursor: '_end_cursor' })),
  q('github:changelog', (s) => page(s.project, { numItems: -1, cursor: null })),
  q('github:changelog', (s) => page(s.project, { numItems: 1, cursor: 'invalid' })),
  q('github:changelog', (s) => page(s.project, { numItems: 1 })),
  q('github:changelog', (s) => ({ ...page(s.project), extra: true })),
  q('github:changelog', (s) => page(s.channel)),
  signIn('chlog'),
  by('chlog', q('github:changelog', (s) => page(s.project))),
  by('chlog', q('github:changelog', (s) => page(s.project, { numItems: -1, cursor: 'invalid' }))),
];
