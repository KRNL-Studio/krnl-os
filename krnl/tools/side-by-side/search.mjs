/* search: the command menu's search (search:all) over issues, docs, database rows, boards, folders and chat, each
   hit checked where it is filed. The words searched for are ones only this script writes. Ranking, the first
   ten (or five) of each kind, short and empty words, archived channels, a second member shut out of a folder
   and let in again, and someone in no workspace. */

import { by, jobs, m, missing, q, signIn, step } from './lib.mjs';

const NO_WORKSPACE = missing(10017);
const text = (value) => [{ type: 'text', text: value, styles: {} }];
const all = (words) => q('search:all', (s) => ({ workspaceId: s.ws, q: words }));

/** Issues, docs, folders and messages in the setup's workspace, with more issues than one search shows. */
function writing() {
  const issue = (title, extra = {}) => m('issues:create', (s) => ({ projectId: s.project, title, ...extra }));
  return [
    issue('Zephyrine budget review', { description: 'zephyrine in the description is not searched' }),
    ...Array.from({ length: 11 }, (_, i) => issue(`Zephyrine ${i + 1} zephyrine${i % 3 ? '' : ' zephyrine'}`)),
    issue('A note about zephyrines'),
    m('docs:create', (s) => ({ workspaceId: s.ws, projectId: s.project, title: 'Zephyrine handbook' }), 'zHandbook'),
    m('docs:create', (s) => ({ workspaceId: s.ws, title: 'Zephyrine loose page' })),
    m('boards:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'Zephyrine board' }), 'zBoard'),
    m('boards:create', (s) => ({ workspaceId: s.ws, name: 'Zephyrine archived board' }), 'zOldBoard'),
    m('boards:update', (s) => ({ boardId: s.zOldBoard, archived: true })),
    m('databases:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'Search leads', properties: [{ id: 'title', name: 'Name', type: 'title' }] }), 'zDatabase'),
    m('databases:rowsAdd', (s) => ({ databaseId: s.zDatabase, batchId: 'search-row', rows: [{ title: 'Zephyrine lead' }] }), 'zRow', (v) => v.ids[0]),
    m('databaseTemplates:save', (s) => ({ databaseId: s.zDatabase, name: 'Zephyrine intake template', values: {} }), 'zTemplate'),
    q('databaseTemplates:list', (s) => ({ databaseId: s.zDatabase }), 'zTemplatePage', (v) => v[0].pageId),
    m('docs:create', (s) => ({ workspaceId: s.ws, projectId: s.project, title: 'Feeding notes' }), 'zNotes'),
    jobs(),
    step('action', 'docs:write', (s) => ({
      docId: s.zNotes,
      blocks: [{ id: 'zn-feeding', type: 'paragraph', content: text('The zephyrine feeding schedule, twice a day.') }],
      expectedRevision: 1,
    })),
    m('folders:create', (s) => ({ projectId: s.project, name: 'Zephyrine work' }), 'zFolder'),
    m('folders:create', (s) => ({ projectId: s.project, parentId: s.zFolder, name: 'Zephyrine drafts' })),
    m('messages:send', (s) => ({ channelId: s.channel, body: `A **zephyrine**   sighting\n\nat noon, <@${s.me}>` }), 'zRoot'),
    m('messages:send', (s) => ({ channelId: s.channel, parentId: s.zRoot, body: `zephyrine ${'and on '.repeat(30)}` })),
    m('messages:send', (s) => ({ channelId: s.general, body: 'zephyrine in general' })),
  ];
}

/** What a search finds, and what it does not look at. */
function searching() {
  return [
    all('zephyrine'),
    all('  ZEPHYRINE  '),
    all('zephyr'),
    all('zephyrine sighting'),
    all('feeding schedule'),
    all('drafts'),
    all('handbook'),
    all('z'),
    all(' z '),
    all(''),
    all('zz'),
    all('?!'),
    // An archived channel's messages are out of search.
    m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'Zephyrine archive' }), 'zArchive'),
    m('messages:send', (s) => ({ channelId: s.zArchive, body: 'quillwort in the archive' })),
    all('quillwort'),
    m('channels:setArchived', (s) => ({ channelId: s.zArchive, archived: true })),
    all('quillwort'),
    // Arguments the validator refuses, and a workspace that is not there.
    q('search:all', () => ({ workspaceId: NO_WORKSPACE, q: 'zephyrine' })),
    q('search:all', (s) => ({ workspaceId: s.project, q: 'zephyrine' })),
    q('search:all', (s) => ({ workspaceId: s.ws })),
    q('search:all', (s) => ({ workspaceId: s.ws, q: 'zephyrine', limit: 5 })),
  ];
}

/** A second member shut out of a folder, then let in, in a workspace of its own; and someone in none. */
function others() {
  const sola = (step) => by('sola', step);
  const sven = (step) => by('sven', step);
  const where = (s) => ({ workspaceId: s.sws });
  const find = (who, words) => by(who, q('search:all', (s) => ({ workspaceId: s.sws, q: words })));
  return [
    signIn('sola'),
    sola(m('workspaces:create', () => ({ name: 'Seeking' }), 'sws')),
    sola(m('projects:create', (s) => ({ workspaceId: s.sws, name: 'Payroll' }), 'sPay')),
    sola(q('workspaces:get', where, 'sola', (v) => v.me._id)),
    sola(m('rooms:createCode', where, 'sCode', (v) => v.display)),
    signIn('sven'),
    sven(m('rooms:enter', (s) => ({ code: s.sCode }))),
    sola(m('folders:create', (s) => ({ projectId: s.sPay, name: 'Lichen admin' }), 'sAdmin')),
    sola(m('folders:setAccess', (s) => ({ folderId: s.sAdmin, members: [s.sola] }))),
    sola(m('issues:create', (s) => ({ projectId: s.sPay, folderId: s.sAdmin, title: 'Lichen salary review' }))),
    sola(m('issues:create', (s) => ({ projectId: s.sPay, title: 'Lichen open plan' }))),
    sola(m('channels:create', (s) => ({ workspaceId: s.sws, projectId: s.sPay, folderId: s.sAdmin, name: 'lichen' }), 'sChannel')),
    sola(m('messages:send', (s) => ({ channelId: s.sChannel, body: 'lichen salary bands are in' }))),
    sola(m('docs:create', (s) => ({ workspaceId: s.sws, projectId: s.sPay, folderId: s.sAdmin, title: 'Lichen salaries' }))),
    sola(m('boards:create', (s) => ({ workspaceId: s.sws, projectId: s.sPay, folderId: s.sAdmin, name: 'Lichen restricted board' })), 'sClosedBoard'),
    sola(m('boards:create', (s) => ({ workspaceId: s.sws, projectId: s.sPay, name: 'Lichen open board' })), 'sOpenBoard'),
    find('sola', 'lichen'),
    find('sven', 'lichen'),
    find('sven', 'salary'),
    find('sven', 'admin'),
    sola(m('folders:setAccess', (s) => ({ folderId: s.sAdmin, members: null }))),
    find('sven', 'lichen'),
    // Someone in no workspace finds nothing, in either.
    signIn('sout'),
    by('sout', q('search:all', (s) => ({ workspaceId: s.sws, q: 'lichen' }))),
    by('sout', all('zephyrine')),
  ];
}

export default [...writing(), ...searching(), ...others()];
