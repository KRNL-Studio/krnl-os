/* channels: a name that differs from an existing channel's only in case. setup.mjs makes the first. */

import { by, m, signIn } from './lib.mjs';

export default [
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'launch room' })),
  // Someone in no workspace makes no channel in it.
  signIn('out'),
  by('out', m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'intruders' }))),
];
