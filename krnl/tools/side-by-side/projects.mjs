/* projects: making them, changing them, and the refusals. setup.mjs makes Launch (key LAU) and
   Launch party (LP). Launch gets its name and key back at the end, for the scripts after this one. */

import { by, m, NO_PROJECT, q, signIn } from './lib.mjs';

const update = (patch) => m('projects:update', (s) => ({ projectId: s.project, ...patch }));
const sidebar = () => q('workspaces:get', (s) => ({ workspaceId: s.ws }));

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: '   ' })),
  // Names that make a key another project has: a number goes on the end.
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Launcher', color: '#0e7490' })),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: `${'Lab '.repeat(30)}` })),

  update({ name: '   ' }),
  update({ key: '!!' }),
  update({ key: 'lp' }),
  update({ color: 'blue' }),
  update({ status: 'gone' }),
  update({ name: '  Launch day  ', key: 'launch-1', color: '#ABCDEF', description: 'x'.repeat(2100), status: 'paused' }),
  sidebar(),
  // The old key stays Launch's: nobody else may take it, by hand or by a new project's name.
  update({ key: 'lch' }),
  m('projects:update', (s) => ({ projectId: s.project2, key: 'LAUNC' })),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Launc' })),
  // Taking an old key back makes it Launch's own again, and keeps the one it leaves.
  update({ key: 'LAUNC' }),
  m('projects:update', (s) => ({ projectId: s.project2, key: 'LCH' })),
  update({}),
  sidebar(),
  update({ name: 'Launch', key: 'LAU', color: '#7e22ce', description: '', status: 'active' }),
  sidebar(),

  // Someone in no workspace makes and changes nothing in it.
  signIn('out'),
  by('out', m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Mine now' }))),
  by('out', m('projects:update', (s) => ({ projectId: s.project, name: 'Mine now' }))),
  m('projects:update', () => ({ projectId: NO_PROJECT, name: 'Nowhere' })),
];
