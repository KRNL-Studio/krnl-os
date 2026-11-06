/* inbox: what the shell asks for on every page. */

import { by, q, signIn } from './lib.mjs';

export default [
  q('inbox:unreadCount', (s) => ({ workspaceId: s.ws })),
  q('inbox:list', (s) => ({ workspaceId: s.ws, done: false })),
  q('inbox:snoozed', (s) => ({ workspaceId: s.ws })),
  // Someone in no workspace has nothing waiting in it.
  signIn('out'),
  by('out', q('inbox:unreadCount', (s) => ({ workspaceId: s.ws }))),
  by('out', q('inbox:list', (s) => ({ workspaceId: s.ws, done: false }))),
];
