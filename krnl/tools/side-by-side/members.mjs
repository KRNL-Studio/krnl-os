/* members: whom the message box offers to mention. */

import { q } from './lib.mjs';

export default [q('members:mentionable', (s) => ({ workspaceId: s.ws }))];
