/* projects: the refusals. setup.mjs makes the projects. */

import { by, m, signIn } from './lib.mjs';

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: '   ' })),
  // Someone in no workspace makes no project in it.
  signIn('out'),
  by('out', m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Mine now' }))),
];
