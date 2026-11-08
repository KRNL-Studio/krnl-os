/* channels: adding one (and the names it is given), renaming it and setting its topic, archiving and
   restoring it, the archived list, deleting one for good, and what someone outside the workspace gets.
   setup.mjs makes the first project channel, "Launch Room". */

import { by, jobs, m, missing, NO_FOLDER, NO_PROJECT, q, signIn } from './lib.mjs';

const NO_CHANNEL = missing(10004);

export default [
  // A name that differs from an existing one only in case, and names the cleaning changes.
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'launch room' })),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: '# spaced out ' })),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'Ünïcode café!' })),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'x'.repeat(50), topic: 't'.repeat(250) })),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: '!!!' })),
  m('channels:create', (s) => ({ workspaceId: s.ws, name: 'General' })),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project2, name: 'general' })),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: NO_PROJECT, name: 'nowhere' })),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.away, name: 'elsewhere' })),
  m('channels:create', (s) => ({ workspaceId: s.ws, folderId: NO_FOLDER, name: 'filed' })),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, folderId: NO_FOLDER, name: 'filed' })),
  m('channels:create', (s) => ({ workspaceId: s.ws, name: 'random', topic: 'Anything' }), 'random'),
  m('channels:create', (s) => ({ workspaceId: s.ws, name: 7 })),

  // Renaming and topics.
  m('channels:update', (s) => ({ channelId: s.channel, name: 'Launch Talk' })),
  m('channels:update', (s) => ({ channelId: s.channel, name: 'launch-talk' })),
  m('channels:update', (s) => ({ channelId: s.channel, name: 'random' })),
  m('channels:update', (s) => ({ channelId: s.random, name: 'Launch Talk' })),
  m('channels:update', (s) => ({ channelId: s.random, name: '***' })),
  m('channels:update', (s) => ({ channelId: s.general, name: 'lobby' })),
  m('channels:update', (s) => ({ channelId: s.general, topic: 'Hello' })),
  m('channels:update', (s) => ({ channelId: s.random, topic: 'é'.repeat(300) })),
  m('channels:update', () => ({ channelId: NO_CHANNEL, name: 'gone' })),
  m('channels:update', (s) => ({ channelId: s.ws, name: 'not a channel' })),
  m('channels:update', (s) => ({ channelId: s.random, name: null })),
  q('workspaces:get', (s) => ({ workspaceId: s.ws })),

  // Archiving and restoring. While it is archived its name is free; restoring it then asks for a rename.
  m('channels:setArchived', (s) => ({ channelId: s.general, archived: true })),
  m('channels:setArchived', (s) => ({ channelId: s.random, archived: true })),
  q('channels:archived', (s) => ({ workspaceId: s.ws })),
  q('workspaces:get', (s) => ({ workspaceId: s.ws })),
  m('channels:create', (s) => ({ workspaceId: s.ws, name: 'random' }), 'again'),
  m('channels:setArchived', (s) => ({ channelId: s.random, archived: false })),
  m('channels:update', (s) => ({ channelId: s.again, name: 'random-2' })),
  m('channels:setArchived', (s) => ({ channelId: s.random, archived: false })),
  m('channels:setArchived', (s) => ({ channelId: s.random, archived: false })),
  q('channels:archived', (s) => ({ workspaceId: s.ws })),
  m('channels:setArchived', () => ({ channelId: NO_CHANNEL, archived: true })),
  m('channels:setArchived', (s) => ({ channelId: s.random })),
  q('channels:archived', (s) => ({ workspaceId: s.ws2 })),
  q('channels:archived', () => ({ workspaceId: missing(10017) })),

  // Someone in no workspace makes, renames and archives nothing in it, and sees no archived list.
  signIn('out'),
  by('out', m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'intruders' }))),
  by('out', m('channels:update', (s) => ({ channelId: s.random, name: 'taken' }))),
  by('out', m('channels:setArchived', (s) => ({ channelId: s.random, archived: true }))),
  by('out', q('channels:archived', (s) => ({ workspaceId: s.ws }))),
  by('out', m('channels:remove', (s) => ({ channelId: s.random, confirm: '#random' }))),

  // Deleting for good: the name typed with its #, owners and admins only, never general, and what was
  // said in it goes with it.
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'Doomed' }), 'doomed'),
  m('messages:send', (s) => ({ channelId: s.doomed, body: 'Last words' }), 'last'),
  m('messages:send', (s) => ({ channelId: s.doomed, parentId: s.last, body: 'A reply' })),
  m('channels:remove', (s) => ({ channelId: s.doomed, confirm: 'doomed' })),
  m('channels:remove', (s) => ({ channelId: s.doomed, confirm: '#Doomed' })),
  m('channels:remove', (s) => ({ channelId: s.general, confirm: '#general' })),
  m('channels:remove', (s) => ({ channelId: s.doomed })),
  m('channels:remove', (s) => ({ channelId: s.ws, confirm: '#doomed' })),
  m('channels:remove', () => ({ channelId: NO_CHANNEL, confirm: '#gone' })),
  m('channels:remove', (s) => ({ channelId: s.doomed, confirm: ' #doomed ' })),
  jobs(),
  q('workspaces:get', (s) => ({ workspaceId: s.ws })),
  q('messages:thread', (s) => ({ rootId: s.last })),
  m('channels:remove', (s) => ({ channelId: s.doomed, confirm: '#doomed' })),
  m('channels:remove', (s) => ({ channelId: s.random, confirm: '#random' })),
  jobs(),
  q('channels:archived', (s) => ({ workspaceId: s.ws })),
];
