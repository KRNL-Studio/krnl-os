/* rooms: room codes, made, listed and revoked by an owner or admin, and entered by new people. In a
   workspace someone else made, so the setup's workspace keeps the people it had. */

import { by, m, missing, NO_PROJECT, q, signIn } from './lib.mjs';

const VIEW = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' };
const NO_CODE = missing(10013);
const NO_WORKSPACE = missing(10017);
const host = (s) => by('host', s);
const codes = (who) => by(who, q('rooms:listCodes', (s) => ({ workspaceId: s.rws })));
const enter = (who, code) => by(who, m('rooms:enter', (s) => ({ code: code(s) })));

export default [
  signIn('host'),
  host(m('workspaces:create', () => ({ name: 'Rooms' }), 'rws')),
  host(m('projects:create', (s) => ({ workspaceId: s.rws, name: 'Lobby' }), 'lobby')),
  // A code for the whole workspace, one for a project that lets two people in within a week, one for
  // admins, one used up before anyone uses it and one that has expired.
  host(m('rooms:createCode', (s) => ({ workspaceId: s.rws }), 'wide')),
  host(m('rooms:createCode', (s) => ({ workspaceId: s.rws, projectId: s.lobby, perms: VIEW, maxUses: 2, expiresInDays: 7 }), 'lobbyCode')),
  host(m('rooms:createCode', (s) => ({ workspaceId: s.rws, role: 'admin' }), 'admins')),
  host(m('rooms:createCode', (s) => ({ workspaceId: s.rws, role: 'guest', maxUses: 0, expiresInDays: 0 }), 'usedUp')),
  host(m('rooms:createCode', (s) => ({ workspaceId: s.rws, expiresInDays: -1 }), 'expired')),
  // Refused: a code that makes owners, a project elsewhere or nowhere, a workspace they are not in or
  // that is not there, and arguments the validator turns away.
  host(m('rooms:createCode', (s) => ({ workspaceId: s.rws, role: 'owner' }))),
  host(m('rooms:createCode', (s) => ({ workspaceId: s.rws, projectId: s.project }))),
  host(m('rooms:createCode', (s) => ({ workspaceId: s.rws, projectId: NO_PROJECT }))),
  host(m('rooms:createCode', (s) => ({ workspaceId: s.ws }))),
  host(m('rooms:createCode', () => ({ workspaceId: NO_WORKSPACE }))),
  host(m('rooms:createCode', (s) => ({ workspaceId: s.rws, role: 'boss' }))),
  host(m('rooms:createCode', (s) => ({ workspaceId: s.rws, perms: { ...VIEW, extra: 'view' } }))),
  host(m('rooms:createCode', (s) => ({ workspaceId: s.rws, maxUses: '2' }))),
  host(m('rooms:createCode', (s) => ({ workspaceId: s.rws, projectId: s.rws }))),
  codes('host'),

  // Someone new comes in with the workspace's code, and again, which gains them nothing.
  signIn('new'),
  enter('new', (s) => s.wide.display),
  enter('new', (s) => s.wide.display),
  // A member sees no codes, and makes and revokes none.
  codes('new'),
  by('new', m('rooms:createCode', (s) => ({ workspaceId: s.rws }))),
  by('new', m('rooms:revokeCode', (s) => ({ codeId: s.wide.id }))),
  // A guest comes in with the project's code, typed however it was copied.
  signIn('gue'),
  enter('gue', (s) => s.lobbyCode.display.toLowerCase().replace('-', ' ')),
  codes('gue'),
  // An owner entering a code gains nothing either.
  enter('host', (s) => s.lobbyCode.display),
  // The project's second use is its last.
  signIn('thr'),
  enter('thr', (s) => s.lobbyCode.display),
  signIn('fou'),
  enter('fou', (s) => s.lobbyCode.display),
  enter('fou', (s) => s.usedUp.display),
  enter('fou', (s) => s.expired.display),
  enter('fou', () => 'nope'),
  // An admin comes in, sees the codes and revokes one, which then opens nothing.
  signIn('adm'),
  enter('adm', (s) => s.admins.display),
  codes('adm'),
  by('adm', m('rooms:revokeCode', (s) => ({ codeId: s.wide.id }))),
  enter('fou', (s) => s.wide.display),
  host(m('rooms:revokeCode', () => ({ codeId: NO_CODE }))),
  host(m('rooms:revokeCode', (s) => ({ codeId: s.lobby }))),
  host(m('rooms:revokeCode', (s) => ({ codeId: s.admins.id, extra: 1 }))),
  codes('host'),
  // Someone with no account yet, and someone in no workspace.
  enter('anon', () => 'AAAA-AAAA'),
  signIn('nob'),
  codes('nob'),
  by('nob', m('rooms:revokeCode', (s) => ({ codeId: s.lobbyCode.id }))),
  by('nob', m('rooms:createCode', (s) => ({ workspaceId: s.rws }))),
  // Guessing is slow: ten tries a minute, then a wait.
  signIn('gss'),
  ...Array.from({ length: 11 }, () => enter('gss', () => 'AAAA-AAAA')),
];
