/* liveSessions: the caller's own devices' sessions. The harness cannot send a session with an
   agent call yet, so there are no sessions to list. */

import { q } from './lib.mjs';

export default [
  q('liveSessions:mine', (s) => ({ workspaceId: s.ws })),
  q('liveSessions:mine', (s) => ({ workspaceId: s.ws2 })),
  q('liveSessions:mine', (s) => ({ workspaceId: s.ws, extra: 1 })),
];
