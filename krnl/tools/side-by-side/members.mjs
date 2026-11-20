/* members: who is in a workspace and in each project, whom the message box offers to mention, roles
   and access changed one or several at a time, removing people and leaving. Mostly in a workspace
   someone else made, which an admin, two members and a guest of one project join with room codes, so
   the setup's workspace keeps the people it had. Each of them holds at most one project's grant: a
   member's grants are listed in the order of their project ids, which are random in today's backend. */

import { agent, by, m, missing, NO_PROJECT, q, signIn } from './lib.mjs';

const VIEW = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' };
const EDIT = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const NO_MEMBER = missing(10009);
const own = (s) => by('own', s);
/** The member `who` is in that workspace, from the owner's list kept as `people`. */
const id = (who) => (s) => s.people.find((p) => p.member.name.toLowerCase().endsWith(who)).member._id;
const list = (who) => by(who, q('members:list', (s) => ({ workspaceId: s.pws })));
const ofProject = (who, project) => by(who, q('members:ofProject', (s) => ({ projectId: project(s) })));
const setRole = (who, target, role) => by(who, m('members:setRole', (s) => ({ memberId: target(s), role })));
const many = (who, path, targets, more = {}) =>
  by(who, m(path, (s) => ({ workspaceId: s.pws, memberIds: targets.map((t) => t(s)), ...more })));

export default [
  q('members:mentionable', (s) => ({ workspaceId: s.ws })),
  // Someone in no workspace is offered nobody.
  signIn('out'),
  by('out', q('members:mentionable', (s) => ({ workspaceId: s.ws }))),

  signIn('own'),
  own(m('workspaces:create', () => ({ name: 'People' }), 'pws')),
  own(m('projects:create', (s) => ({ workspaceId: s.pws, name: 'Vale' }), 'vale')),
  own(m('projects:create', (s) => ({ workspaceId: s.pws, name: 'Website' }), 'site')),
  own(m('rooms:createCode', (s) => ({ workspaceId: s.pws, role: 'admin' }), 'admins')),
  own(m('rooms:createCode', (s) => ({ workspaceId: s.pws }), 'everyone')),
  own(m('rooms:createCode', (s) => ({ workspaceId: s.pws, projectId: s.vale, perms: VIEW }), 'guests')),
  ...[
    ['adm', 'admins'],
    ['mem', 'everyone'],
    ['two', 'everyone'],
    ['gst', 'guests'],
  ].flatMap(([who, code]) => [signIn(who), by(who, m('rooms:enter', (s) => ({ code: s[code].display })))]),
  own(q('members:list', (s) => ({ workspaceId: s.pws }), 'people')),

  // An agent's whole status and project activity, with work visible to an admin only.
  own(m('keys:create', (s) => ({ workspaceId: s.pws, label: 'People status' }), 'peopleKey', (v) => v.key)),
  agent('checkin', (s) => ({ key: s.peopleKey, agent: 'codex@people', args: { doing: 'porting' } })),
  own(m('members:setAccess', (s) => ({ memberId: id('mem')(s), perms: VIEW }))),
  ...['adm', 'mem'].map(list),
  ...['adm', 'mem'].map((who) => ofProject(who, (s) => s.vale)),

  // What each sees: emails and grants for owners and admins only, and a guest only the people of Vale.
  ...['adm', 'mem', 'gst', 'out'].map(list),
  ...['own', 'gst', 'out'].map((who) => by(who, q('members:mentionable', (s) => ({ workspaceId: s.pws })))),
  // Who can reach a project, and how; what each may do there is for admins only.
  ...['own', 'mem', 'gst', 'out'].map((who) => ofProject(who, (s) => s.vale)),
  ofProject('own', (s) => s.site),
  ofProject('gst', (s) => s.site),
  ofProject('own', (s) => s.project),
  ofProject('own', () => NO_PROJECT),
  ofProject('own', (s) => s.pws),

  // Roles, one at a time.
  own(m('members:leave', (s) => ({ workspaceId: s.pws }))),
  setRole('own', id('own'), 'admin'),
  setRole('own', id('two'), 'guest'),
  setRole('adm', id('own'), 'member'),
  setRole('adm', id('two'), 'owner'),
  setRole('adm', id('two'), 'member'),
  setRole('mem', id('two'), 'guest'),
  setRole('gst', id('two'), 'guest'),
  setRole('out', id('two'), 'guest'),
  setRole('own', () => NO_MEMBER, 'guest'),
  setRole('own', id('two'), 'boss'),
  own(m('members:setRole', (s) => ({ memberId: s.vale, role: 'guest' }))),

  // Access, for one project or the whole workspace.
  own(m('members:setAccess', (s) => ({ memberId: id('gst')(s), projectId: s.vale, perms: EDIT }))),
  by('adm', m('members:setAccess', (s) => ({ memberId: id('two')(s), projectId: s.site, perms: VIEW }))),
  own(m('members:setAccess', (s) => ({ memberId: id('mem')(s), perms: null }))),
  own(m('members:setAccess', (s) => ({ memberId: id('mem')(s), projectId: s.site, perms: null }))),
  by('mem', m('members:setAccess', (s) => ({ memberId: id('two')(s), perms: EDIT }))),
  by('out', m('members:setAccess', (s) => ({ memberId: id('two')(s), perms: EDIT }))),
  own(m('members:setAccess', () => ({ memberId: NO_MEMBER, perms: null }))),
  own(m('members:setAccess', (s) => ({ memberId: id('two')(s), projectId: s.away, perms: VIEW }))),
  own(m('members:setAccess', (s) => ({ memberId: id('two')(s) }))),
  own(m('members:setAccess', (s) => ({ memberId: id('two')(s), perms: { chat: 'edit' } }))),
  list('own'),
  ofProject('own', (s) => s.site),
  ofProject('mem', (s) => s.vale),
  ofProject('gst', (s) => s.vale),

  // Several at once: each is checked as one change is, and one that is refused is skipped, saying why.
  many('gst', 'members:setRoleMany', [id('two')], { role: 'guest' }),
  many('out', 'members:setRoleMany', [id('two')], { role: 'guest' }),
  many('own', 'members:setRoleMany', [id('two'), id('mem'), id('own'), () => NO_MEMBER, id('two')], { role: 'member' }),
  many('adm', 'members:setRoleMany', [id('own'), id('two'), id('adm')], { role: 'owner' }),
  many('own', 'members:setRoleMany', Array(101).fill(id('two')), { role: 'guest' }),
  many('own', 'members:setRoleMany', [], { role: 'guest' }),
  many('own', 'members:setRoleMany', [id('two')], { role: 'boss' }),
  many('mem', 'members:removeMany', [id('two')]),
  many('out', 'members:removeMany', [id('two')]),
  many('adm', 'members:removeMany', [id('own'), id('two'), id('adm'), () => NO_MEMBER]),
  many('own', 'members:removeMany', [id('two')]),
  list('own'),

  // One at a time, and leaving.
  by('adm', m('members:remove', (s) => ({ memberId: id('own')(s) }))),
  by('mem', m('members:remove', (s) => ({ memberId: id('gst')(s) }))),
  own(m('members:remove', (s) => ({ memberId: id('gst')(s) }))),
  own(m('members:remove', (s) => ({ memberId: id('gst')(s) }))),
  own(m('members:remove', () => ({ memberId: NO_MEMBER }))),
  list('gst'),
  ofProject('gst', (s) => s.vale),
  by('mem', m('members:leave', (s) => ({ workspaceId: s.pws }))),
  by('mem', m('members:leave', (s) => ({ workspaceId: s.pws }))),
  by('out', m('members:leave', (s) => ({ workspaceId: s.pws }))),
  own(m('members:leave', (s) => ({ workspaceId: s.vale }))),
  setRole('own', id('adm'), 'owner'),
  own(m('members:leave', (s) => ({ workspaceId: s.pws }))),
  list('adm'),
  list('own'),

  // Let back in with the guests' code: a guest of Vale again, with only what that code gives.
  by('gst', m('rooms:enter', (s) => ({ code: s.guests.display }))),
  list('adm'),
  ofProject('adm', (s) => s.vale),
  by('gst', q('members:mentionable', (s) => ({ workspaceId: s.pws }))),
];
