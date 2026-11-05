/* workspaces: listing and visiting them, and the refusals. setup.mjs makes the two workspaces. */

import { m, q } from './lib.mjs';

export default [
  q('workspaces:mine', () => ({})),
  m('workspaces:visit', (s) => ({ workspaceId: s.ws })),
  m('workspaces:create', () => ({ name: '' })),
  // A well-formed id from another database.
  q('workspaces:get', () => ({ workspaceId: 'm57ap789pmya6wv3f3h92ha8bvk5agxf' })),
];
