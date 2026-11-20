/* workspaces: making them, listing and visiting them, their settings, and the refusals. setup.mjs
   makes the two workspaces. Someone who is in neither sees none of them. */

import { by, m, q, signIn } from './lib.mjs';

export default [
  q('workspaces:mine', () => ({})),
  m('workspaces:visit', (s) => ({ workspaceId: s.ws })),
  m('workspaces:create', () => ({ name: '' })),
  // A well-formed id from another database.
  q('workspaces:get', () => ({ workspaceId: 'm57ap789pmya6wv3f3h92ha8bvk5agxf' })),

  // Settings: a name is trimmed and cut to 60, an empty one is refused, a colour is kept as given.
  m('workspaces:update', (s) => ({ workspaceId: s.ws, name: '   ' })),
  m('workspaces:update', (s) => ({ workspaceId: s.ws, name: `  ${'Studio '.repeat(10)}  `, color: '#123456' })),
  q('workspaces:get', (s) => ({ workspaceId: s.ws })),
  m('workspaces:update', (s) => ({ workspaceId: s.ws })),
  m('workspaces:update', (s) => ({ workspaceId: s.ws, name: 'Studio', color: '#4f46e5' })),
  m('workspaces:setAgentTriage', (s) => ({ workspaceId: s.ws, on: true })),
  q('workspaces:get', (s) => ({ workspaceId: s.ws })),
  m('workspaces:setAgentTriage', (s) => ({ workspaceId: s.ws, on: false })),
  m('workspaces:setAgentTriage', (s) => ({ workspaceId: s.ws, on: 'yes' })),
  q('workspaces:mine', () => ({})),

  signIn('out'),
  by('out', q('users:me', () => ({}))),
  by('out', q('workspaces:mine', () => ({}))),
  by('out', q('workspaces:get', (s) => ({ workspaceId: s.ws }))),
  by('out', m('workspaces:visit', (s) => ({ workspaceId: s.ws }))),
  by('out', m('workspaces:update', (s) => ({ workspaceId: s.ws, name: 'Mine now' }))),
  by('out', m('workspaces:setAgentTriage', (s) => ({ workspaceId: s.ws, on: true }))),

  // One account makes three workspaces, and is then refused a fourth, with the same words.
  signIn('cap'),
  by('cap', m('workspaces:create', () => ({ name: '  One  ' }))),
  by('cap', m('workspaces:create', () => ({ name: 'Two' }))),
  by('cap', m('workspaces:create', () => ({ name: 'Three' }))),
  by('cap', m('workspaces:create', () => ({ name: 'Four' }))),
  by('cap', q('workspaces:mine', () => ({}))),
];
