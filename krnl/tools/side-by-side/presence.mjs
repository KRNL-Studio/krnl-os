/* presence: a room's ticket, and a room that is not a workspace. */

import { q } from './lib.mjs';

export default [q('presence:room', (s) => ({ roomId: s.ws })), q('presence:room', () => ({ roomId: 'nonsense' }))];
