/* github: what the issues page and an issue ask for, with no repository connected. */

import { q } from './lib.mjs';

export default [
  q('github:forProject', (s) => ({ projectId: s.project })),
  q('github:proposals', (s) => ({ projectId: s.project })),
  q('github:issueLinks', (s) => ({ issueId: s.i1 })),
];
