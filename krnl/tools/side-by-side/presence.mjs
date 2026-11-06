/* presence: a room's ticket, and a room that is not a workspace. */

import { by, q, signIn } from './lib.mjs';

export default [
  q('presence:room', (s) => ({ roomId: s.ws })),
  q('presence:room', () => ({ roomId: 'nonsense' })),
  // Someone in no workspace gets no ticket to its room.
  signIn('out'),
  by('out', q('presence:room', (s) => ({ roomId: s.ws }))),
];
