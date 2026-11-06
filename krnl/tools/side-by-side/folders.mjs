/* folders: making, naming, nesting, moving and deleting folders, filing things in them, what a folder
   holds and who may be let in, with the refusals. A second member is shut out of a restricted folder,
   a guest sees only their project's open folders, and someone in no workspace reaches none of it.
   Agents are left out: the core cannot check one in yet.
   Boards and databases are left out: the core has no tables for them yet and files them as unported.
   setup.mjs makes the projects, the channel and the issues used here. */

import { by, idOf, m, missing, NO_FOLDER, NO_PROJECT, q, signIn } from './lib.mjs';

const NO_MEMBER = missing(10009);
const NO_CHANNEL = missing(10004);

const get = (who) => (who ? by(who, q('workspaces:get', (s) => ({ workspaceId: s.ws }))) : q('workspaces:get', (s) => ({ workspaceId: s.ws })));
const contents = (project) => q('folders:contents', (s) => ({ projectId: s[project] }));
const audience = (folder) => q('folders:audience', (s) => ({ folderId: s[folder] }));
const make = (keep, name, parent, project = 'project') =>
  m('folders:create', (s) => ({ projectId: s[project], name, ...(parent ? { parentId: s[parent] } : {}) }), keep);
const file = (kind, item, folder) => m('folders:file', (s) => ({ kind, id: s[item], folderId: folder ? s[folder] : null }));
const issue = (item) => q('issues:get', (s) => ({ issueId: s[item] }));

/** Making folders, naming them and moving them about. */
function organise() {
  return [
    make('fM', '  Marketing  '),
    make('fA', 'Admin'),
    make('fC', 'Campaigns', 'fM'),
    make('fQ', 'Q4', 'fC'),
    make('fLong', 'A name far longer than the sixty letters a folder name keeps, cut off'),
    make('fP2', 'Elsewhere', null, 'project2'),
    m('folders:create', (s) => ({ projectId: s.project, name: '  \n ' })),
    m('folders:create', (s) => ({ projectId: s.project, parentId: NO_FOLDER, name: 'Lost' })),
    m('folders:create', () => ({ projectId: NO_PROJECT, name: 'Lost' })),
    // A parent in another project.
    m('folders:create', (s) => ({ projectId: s.project2, parentId: s.fM, name: 'Crossed' })),
    m('folders:create', (s) => ({ projectId: s.project, name: 'Extra', colour: 'red' })),
    m('folders:rename', (s) => ({ folderId: s.fA, name: ' Admin   and\tfinance ' })),
    m('folders:rename', (s) => ({ folderId: s.fA, name: '' })),
    m('folders:rename', () => ({ folderId: NO_FOLDER, name: 'Nothing' })),
    m('folders:rename', (s) => ({ folderId: s.project, name: 'Not a folder' })),
    m('folders:move', (s) => ({ folderId: s.fA, parentId: null, before: s.fM })),
    m('folders:move', (s) => ({ folderId: s.fQ, parentId: null })),
    m('folders:move', (s) => ({ folderId: s.fLong, parentId: s.fM, before: s.fC })),
    m('folders:move', (s) => ({ folderId: s.fM, parentId: s.fC })),
    m('folders:move', (s) => ({ folderId: s.fM, parentId: s.fM })),
    m('folders:move', (s) => ({ folderId: s.fM, parentId: null, before: s.fC })),
    m('folders:move', (s) => ({ folderId: s.fM, parentId: null, before: NO_FOLDER })),
    m('folders:move', (s) => ({ folderId: s.fM, parentId: NO_FOLDER })),
    m('folders:move', (s) => ({ folderId: s.fQ, parentId: s.fP2 })),
    m('folders:move', (s) => ({ folderId: s.fQ })),
    m('folders:move', () => ({ folderId: NO_FOLDER, parentId: null })),
    get(),
  ];
}

/** Filing issues and channels in folders, one at a time and several at once, and what a folder holds. */
function filing() {
  return [
    q('workspaces:get', (s) => ({ workspaceId: s.ws }), 'projectGeneral', (v, s) => v.channels.find((c) => c.projectId === s.project && c.name === 'general')._id),
    file('issue', 'i1', 'fC'),
    file('issue', 'i1', 'fC'),
    file('channel', 'channel', 'fM'),
    file('channel', 'projectGeneral', 'fM'),
    file('channel', 'general', 'fM'),
    file('issue', 'i1', 'fP2'),
    file('issue', 'far', 'fM'),
    m('folders:file', () => ({ kind: 'issue', id: 'nonsense', folderId: null })),
    m('folders:file', () => ({ kind: 'channel', id: NO_CHANNEL, folderId: null })),
    m('folders:file', (s) => ({ kind: 'issue', id: s.i1, folderId: NO_FOLDER })),
    m('folders:file', (s) => ({ kind: 'folder', id: s.i1, folderId: null })),
    m('folders:file', (s) => ({ kind: 'issue', id: s.i1 })),
    m('issues:create', (s) => ({ projectId: s.project, title: 'Filed from the start', folderId: s.fQ }), 'i4', idOf),
    m('issues:create', (s) => ({ projectId: s.project, title: 'Loose' }), 'i5', idOf),
    m('folders:fileMany', (s) => ({
      workspaceId: s.ws,
      folderId: s.fM,
      items: [
        { kind: 'issue', id: s.i4 },
        { kind: 'issue', id: s.far },
        { kind: 'channel', id: s.projectGeneral },
        { kind: 'issue', id: 'nonsense' },
        { kind: 'issue', id: s.i5 },
        { kind: 'issue', id: s.i4 },
      ],
    })),
    m('folders:fileMany', (s) => ({ workspaceId: s.ws, folderId: null, items: [{ kind: 'issue', id: s.i4 }] })),
    m('folders:fileMany', (s) => ({ workspaceId: s.ws, folderId: s.fM, items: [] })),
    m('folders:fileMany', (s) => ({ workspaceId: s.ws, folderId: null, items: Array.from({ length: 101 }, (_, i) => ({ kind: 'issue', id: `x${i}` })) })),
    m('folders:fileMany', (s) => ({ workspaceId: s.ws, folderId: s.fP2, items: [{ kind: 'issue', id: s.i5 }] })),
    contents('project'),
    contents('project2'),
    contents('away'),
    q('folders:contents', () => ({ projectId: NO_PROJECT })),
    issue('i1'),
    q('issues:list', (s) => ({ projectId: s.project, closedLimit: 200 })),
  ];
}

/** Choosing who sees a folder, and the access dialog. */
function access() {
  return [
    audience('fM'),
    q('folders:audience', () => ({ folderId: NO_FOLDER })),
    m('folders:setAccess', (s) => ({ folderId: s.fA, members: [s.me, s.me] })),
    audience('fA'),
    m('folders:setAccess', (s) => ({ folderId: s.fA, members: [NO_MEMBER] })),
    q('workspaces:get', (s) => ({ workspaceId: s.ws2 }), 'meAway', (v) => v.me._id),
    m('folders:setAccess', (s) => ({ folderId: s.fA, members: [s.meAway] })),
    make('fPay', 'Payroll', 'fA'),
    audience('fPay'),
    m('folders:setAccess', (s) => ({ folderId: s.fPay, members: [] })),
    audience('fPay'),
    m('folders:setAccess', (s) => ({ folderId: s.fPay })),
    m('folders:setAccess', (s) => ({ folderId: s.fPay, members: null })),
    get(),
  ];
}

/** A second member kept out of a folder restricted to the owner, then let in, and a guest of one
 *  project. In a workspace of their own, so the setup's workspace keeps the people it had. */
function others() {
  const boss = (step) => by('boss', step);
  const office = (s) => ({ workspaceId: s.ows });
  const sees = (who) => by(who, q('workspaces:get', office));
  return [
    signIn('boss'),
    boss(m('workspaces:create', () => ({ name: 'Office' }), 'ows')),
    boss(m('projects:create', (s) => ({ workspaceId: s.ows, name: 'Front desk' }), 'desk')),
    boss(m('projects:create', (s) => ({ workspaceId: s.ows, name: 'Back office' }), 'back')),
    boss(q('workspaces:get', office, 'boss', (v) => v.me._id)),
    boss(m('rooms:createCode', office, 'code', (v) => v.display)),
    signIn('bea'),
    by('bea', m('rooms:enter', (s) => ({ code: s.code }))),
    by('bea', q('workspaces:get', office, 'bea', (v) => v.me._id)),
    boss(make('oA', 'Admin', null, 'desk')),
    boss(make('oBack', 'Archive', null, 'back')),
    by('bea', make('oB', 'Bea', null, 'desk')),
    by('bea', m('issues:create', (s) => ({ projectId: s.desk, title: 'Bea writes' }), 'iB', idOf)),
    boss(m('issues:create', (s) => ({ projectId: s.desk, title: 'Payroll run', folderId: s.oA }), 'iA', idOf)),
    boss(m('channels:create', (s) => ({ workspaceId: s.ows, projectId: s.desk, folderId: s.oA, name: 'payroll' }), 'payroll')),
    boss(m('folders:setAccess', (s) => ({ folderId: s.oA, members: [s.boss] }))),
    // Shut out: the sidebar, what the folder holds, the issue in it, every change, and the dialog.
    sees('bea'),
    by('bea', contents('desk')),
    by('bea', issue('iA')),
    by('bea', q('issues:list', (s) => ({ projectId: s.desk, closedLimit: 200 }))),
    by('bea', m('folders:rename', (s) => ({ folderId: s.oA, name: 'Mine now' }))),
    by('bea', m('folders:move', (s) => ({ folderId: s.oA, parentId: null }))),
    by('bea', m('folders:remove', (s) => ({ folderId: s.oA }))),
    by('bea', m('folders:setAccess', (s) => ({ folderId: s.oA, members: null }))),
    by('bea', make(undefined, 'Inside', 'oA', 'desk')),
    by('bea', file('issue', 'iA', null)),
    by('bea', file('channel', 'payroll', null)),
    by('bea', file('issue', 'iB', 'oA')),
    by('bea', m('folders:fileMany', (s) => ({ workspaceId: s.ows, folderId: s.oA, items: [{ kind: 'issue', id: s.iB }] }))),
    by('bea', m('folders:move', (s) => ({ folderId: s.oB, parentId: s.oA }))),
    by('bea', audience('oA')),
    by('bea', audience('oB')),
    // A member does not choose who sees a folder, even one she made.
    by('bea', m('folders:setAccess', (s) => ({ folderId: s.oB, members: [s.bea] }))),
    // Let in, she still may not narrow what others see, nor open what is closed.
    boss(m('folders:setAccess', (s) => ({ folderId: s.oA, members: [s.boss, s.bea] }))),
    boss(audience('oA')),
    sees('bea'),
    by('bea', contents('desk')),
    by('bea', file('issue', 'iB', 'oA')),
    by('bea', file('issue', 'iA', null)),
    by('bea', m('folders:move', (s) => ({ folderId: s.oB, parentId: s.oA }))),
    by('bea', m('folders:move', (s) => ({ folderId: s.oA, parentId: s.oB }))),
    by('bea', m('folders:remove', (s) => ({ folderId: s.oA }))),
    by('bea', m('folders:rename', (s) => ({ folderId: s.oA, name: 'Shared admin' }))),
    by('bea', m('folders:remove', (s) => ({ folderId: s.oB }))),
    boss(file('issue', 'iB', 'oA')),
    by('bea', issue('iB')),
    boss(make('oPay', 'Payroll', 'oA', 'desk')),
    boss(m('folders:setAccess', (s) => ({ folderId: s.oPay, members: [s.bea] }))),

    // A guest of the front desk sees its open folders and nothing of the back office.
    boss(m('rooms:createCode', (s) => ({ workspaceId: s.ows, projectId: s.desk }), 'guestCode', (v) => v.display)),
    signIn('gus'),
    by('gus', m('rooms:enter', (s) => ({ code: s.guestCode }))),
    by('gus', q('workspaces:get', office, 'gus', (v) => v.me._id)),
    by('gus', contents('desk')),
    by('gus', contents('back')),
    by('gus', make('oG', 'Client', null, 'desk')),
    by('gus', make(undefined, 'Not here', null, 'back')),
    by('gus', m('folders:move', (s) => ({ folderId: s.oBack, parentId: null }))),
    by('gus', file('issue', 'iA', null)),
    by('gus', m('issues:create', (s) => ({ projectId: s.desk, title: 'From the client' }), 'iG', idOf)),
    by('gus', file('issue', 'iG', 'oG')),
    by('gus', file('issue', 'iG', 'oPay')),
    by('gus', audience('oG')),
    by('gus', m('folders:setAccess', (s) => ({ folderId: s.oG, members: null }))),
    boss(audience('oG')),
    boss(m('folders:setAccess', (s) => ({ folderId: s.oPay, members: [s.bea, s.gus] }))),
    boss(m('folders:setAccess', (s) => ({ folderId: s.oG, members: [s.gus] }))),
    sees('gus'),
    sees('bea'),
    boss(m('folders:remove', (s) => ({ folderId: s.oA }))),
    by('gus', contents('desk')),
    boss(contents('desk')),
  ];
}

/** Deleting folders: what is in one moves up to its parent. */
function removing() {
  return [
    m('folders:remove', (s) => ({ folderId: s.fM })),
    get(),
    issue('i5'),
    contents('project'),
    m('folders:remove', (s) => ({ folderId: s.fC })),
    issue('i1'),
    m('folders:remove', (s) => ({ folderId: s.fC })),
    m('folders:remove', () => ({ folderId: NO_FOLDER })),
    m('folders:remove', (s) => ({ folderId: s.fQ, also: true })),
    m('folders:remove', (s) => ({ folderId: s.fA })),
    get(),
  ];
}

/** Someone in no workspace reaches none of it. */
function outsider() {
  return [
    signIn('out'),
    by('out', make(undefined, 'Intruders')),
    by('out', m('folders:rename', (s) => ({ folderId: s.fQ, name: 'Mine' }))),
    by('out', m('folders:move', (s) => ({ folderId: s.fQ, parentId: null }))),
    by('out', m('folders:setAccess', (s) => ({ folderId: s.fQ, members: null }))),
    by('out', file('issue', 'i1', 'fQ')),
    by('out', m('folders:fileMany', (s) => ({ workspaceId: s.ws, folderId: null, items: [{ kind: 'issue', id: s.i1 }] }))),
    by('out', contents('project')),
    by('out', audience('fQ')),
    by('out', m('folders:remove', (s) => ({ folderId: s.fQ }))),
  ];
}

export default [...organise(), ...filing(), ...access(), ...others(), ...removing(), ...outsider()];
