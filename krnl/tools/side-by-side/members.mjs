/* members: whom the message box offers to mention. */

import { by, q, signIn } from './lib.mjs';

export default [
  q('members:mentionable', (s) => ({ workspaceId: s.ws })),
  // Someone in no workspace is offered nobody.
  signIn('out'),
  by('out', q('members:mentionable', (s) => ({ workspaceId: s.ws }))),
];
