/* presence: a room's ticket, and the rooms a caller gets none for. A board's room waits for boards
   (T7): the core answers presence:boardRoom with "not in the desktop app yet". */

import { by, missing, NO_PROJECT, q, signIn } from './lib.mjs';

export default [
  q('presence:room', (s) => ({ roomId: s.ws })),
  q('presence:room', () => ({ roomId: 'nonsense' })),
  q('presence:room', () => ({ roomId: NO_PROJECT })),
  q('presence:room', () => ({ roomId: missing(10017) })),
  q('presence:room', () => ({ roomId: 7 })),
  q('presence:room', () => ({})),
  signIn('pia'),
  by('pia', q('presence:room', (s) => ({ roomId: s.ws }))),
];
