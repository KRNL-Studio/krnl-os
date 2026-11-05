/* workspaces: listing and visiting them, and the refusals. setup.mjs makes the two workspaces.
   Someone who is in neither sees none of them. */

import { by, m, q, signIn } from './lib.mjs';

export default [
  q('workspaces:mine', () => ({})),
  m('workspaces:visit', (s) => ({ workspaceId: s.ws })),
  m('workspaces:create', () => ({ name: '' })),
  // A well-formed id from another database.
  q('workspaces:get', () => ({ workspaceId: 'm57ap789pmya6wv3f3h92ha8bvk5agxf' })),
  signIn('out'),
  by('out', q('users:me', () => ({}))),
  by('out', q('workspaces:mine', () => ({}))),
  by('out', q('workspaces:get', (s) => ({ workspaceId: s.ws }))),
  by('out', m('workspaces:visit', (s) => ({ workspaceId: s.ws }))),
];
