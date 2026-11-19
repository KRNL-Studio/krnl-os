/* What every module's script can count on, made before any of them runs: the person (from the
   runner), a workspace with two projects, a project channel and an issue, and a second workspace
   with a project and an issue, for things that belong somewhere else. Kept in state as:

     ws, project, project2, channel, me, general       the first workspace
     i1                                                an issue in its first project
     ws2, general2, away, far                          the second: its #general, a project, an issue

   Today's backend lets one person make three workspaces, and this makes two. */

import { idOf, m, q } from './lib.mjs';

export default [
  m('users:ensure', (s) => ({ name: s.name, email: s.email })),
  q('users:me', () => ({})),
  m('workspaces:create', () => ({ name: 'Studio' }), 'ws'),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Launch' }), 'project'),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Launch party' }), 'project2'),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'Launch Room' }), 'channel'),
  q('workspaces:get', (s) => ({ workspaceId: s.ws }), 'me', (v, s) => {
    s.general = v.channels.find((c) => !c.projectId)._id;
    return v.me._id;
  }),
  m('issues:create', (s) => ({ projectId: s.project, title: 'Write the launch checklist', status: 'todo', priority: 2 }), 'i1', idOf),
  m('workspaces:create', () => ({ name: 'Elsewhere' }), 'ws2'),
  q('workspaces:get', (s) => ({ workspaceId: s.ws2 }), 'general2', (v) => v.channels.find((c) => !c.projectId)._id),
  m('projects:create', (s) => ({ workspaceId: s.ws2, name: 'Away' }), 'away'),
  m('issues:create', (s) => ({ projectId: s.away, title: 'Far away' }), 'far', idOf),
];
