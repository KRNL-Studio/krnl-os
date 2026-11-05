/* inbox: what the shell asks for on every page. */

import { q } from './lib.mjs';

export default [
  q('inbox:unreadCount', (s) => ({ workspaceId: s.ws })),
  q('inbox:list', (s) => ({ workspaceId: s.ws, done: false })),
  q('inbox:snoozed', (s) => ({ workspaceId: s.ws })),
];
