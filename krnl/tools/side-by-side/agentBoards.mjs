/* agentBoards: the agent board actions (agentApi.ts boards, board_create, board_add, board_edit,
   board_image, board_read and board_update, from lib/agentBoards.ts), with a device key of their own
   on a project and boards of their own. No step starts a run.

   A card, part, arrow or frame an agent makes gets a random id (agentBoards.ts `rid`) on each side,
   which no normalising can pair up, so no call here answers one: the boards are made by boards:create
   from a document whose cards, parts and arrows have fixed ids, and board_create and board_add are
   called only where they are refused. board_edit's edits are ones that answer the ids they were given
   (text, tick, items, style, resize, move, disconnect, delete, board), never connect, add_part or
   frame. board_upload_url is left out: its one-use URL carries a token. So is a board_image that
   places a picture, which needs that URL; board_image is called where it is refused. The Rust tests
   cover all of these. */

import { agent, m, mayFail, missing } from './lib.mjs';

const BOT = 'Board Bot';
/** One agent API call by BOT, with this module's key. */
const call = (action, args = () => ({})) => agent(action, (s) => ({ key: s.boardsKey, agent: BOT, args: args(s) }));
const edit = (edits) => call('board_edit', (s) => ({ id: s.agentBoard, edits }));

const hug = { mode: 'hug' };
const chrome = { background: true, border: true, fill: 'white' };
const card = (id, x, components) => ({ id, x, y: 0, width: { mode: 'fixed', value: 380 }, height: hug, chrome, components, children: [] });
const document = JSON.stringify({
  id: 'side-agent-board',
  name: 'Agent plan',
  theme: 'paper',
  links: [],
  cards: [
    card('cscope', 0, [
      { id: 'kscope', kind: 'title', text: 'Scope' },
      { id: 'kwords', kind: 'text', text: 'What ships on day one' },
    ]),
    card('cbuild', 420, [{ id: 'klist', kind: 'checklist', items: ['API', 'Canvas'], done: [false, true] }]),
    card('ctell', 840, [
      { id: 'ktell', kind: 'headline', text: 'Tell people' },
      { id: 'klink', kind: 'link', url: 'https://example.com/notes', title: 'Release notes', host: 'example.com' },
      { id: 'ktoggle', kind: 'toggle', text: 'Channels', open: true, children: [{ id: 'kbul', kind: 'bullets', items: ['Blog', 'Email'] }] },
    ]),
  ],
  arrows: [
    { id: 'aone', from: { cardId: 'cscope' }, to: { cardId: 'cbuild' } },
    { id: 'atwo', from: { cardId: 'cbuild' }, to: { cardId: 'ctell' } },
  ],
});

export default [
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Side by side boards' }), 'boardsKey', (v) => v.key)),
  call('checkin', () => ({ doing: 'Checking boards side by side' })),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Agent boards' }), 'agentBoardsProject'),
  m('folders:create', (s) => ({ projectId: s.agentBoardsProject, name: 'Plans' }), 'agentBoardsFolder'),
  m('boards:create', (s) => ({ workspaceId: s.ws, projectId: s.agentBoardsProject, name: 'Agent plan', board: document }), 'agentBoard'),
  m('boards:create', (s) => ({ workspaceId: s.ws, projectId: s.agentBoardsProject, name: 'Twin', board: document }), 'agentTwin'),
  m('boards:create', (s) => ({ workspaceId: s.ws, projectId: s.agentBoardsProject, name: 'twin', board: document })),

  // Listing and reading, by id and by name.
  call('boards', () => ({ project: 'Agent boards' })),
  call('boards', () => ({ project: 'Agent boards', folder: 'Plans' })),
  call('boards', () => ({ project: 'Nowhere' })),
  call('board_read', (s) => ({ id: s.agentBoard })),
  call('board_read', () => ({ id: 'agent plan', project: 'Agent boards' })),
  call('board_read', () => ({ id: 'Twin', project: 'Agent boards' })),
  call('board_read', () => ({ id: 'Nope', project: 'Agent boards' })),
  call('board_read', () => ({ id: missing(10003) })),
  call('board_read', (s) => ({ id: s.agentBoard, project: null })),

  // Edits that answer only the ids they were given, then the board as they left it.
  edit([
    { op: 'text', card: 'cscope', part: 'kwords', text: 'Day one: boards and agents' },
    { op: 'tick', card: 'cbuild', item: 'api' },
    { op: 'tick', card: 'cbuild', item: 1, done: false },
    { op: 'tick', card: 'cbuild', item: 1, done: false },
    { op: 'items', card: 'cbuild', items: ['API', 'Canvas', 'Docs'] },
    { op: 'style', card: 'cscope', fill: 'pink', border: false, textSize: 's' },
    { op: 'style', card: 'ctell', shape: 'diamond' },
    { op: 'resize', card: 'cbuild', width: 'hug', height: 300 },
    { op: 'move', card: 'cscope', x: -400, y: 0 },
    { op: 'move_part', card: 'ctell', part: 'klink', index: 0 },
    { op: 'disconnect', from: 'cbuild', to: 'ctell' },
    { op: 'board', wrap: false, overlap: true },
  ]),
  call('board_read', (s) => ({ id: s.agentBoard })),
  edit([{ op: 'remove_part', card: 'ctell', part: 'kbul' }, { op: 'disconnect', arrow: 'aone' }, { op: 'delete', card: 'ctell' }]),
  call('board_read', (s) => ({ id: s.agentBoard })),

  // Refusals, each before anything is written.
  edit([{ op: 'text', card: 'cscope', text: 'x' }]),
  edit([{ op: 'paint', card: 'cscope' }]),
  edit([{ op: 'text', card: 'cnope', text: 'x' }]),
  edit([{ op: 'tick', card: 'cbuild', item: 'Nothing' }]),
  edit([{ op: 'style', card: 'cscope', fill: 'purple' }]),
  edit([{ op: 'resize', card: 'cscope', width: 5 }]),
  edit([{ op: 'move', card: 'cscope', x: 1 }]),
  edit([{ op: 'connect', from: 'cscope', to: 'cscope' }]),
  edit([{ op: 'add_part', card: 'cscope', kind: 'text', items: ['x'] }]),
  edit([{ op: 'edit_frame', frame: 'Nothing', name: 'x' }]),
  edit([{ op: 'board' }]),
  edit([null]),
  call('board_edit', (s) => ({ id: s.agentBoard })),
  call('board_edit', () => ({ id: 'Twin', project: 'Agent boards', edits: [{ op: 'board', wrap: true }] })),
  call('board_create', () => ({ name: 'Checks' })),
  call('board_create', () => ({ name: 'Checks', cards: [{ title: 'One' }, null] })),
  call('board_create', () => ({ name: 'Checks', cards: [{ title: 'x'.repeat(301) }] })),
  call('board_create', () => ({ name: 'Checks', cards: [{ checklist: [{ label: 'x' }] }] })),
  call('board_create', () => ({ name: 'Checks', cards: [{ title: 'x', x: 3 }] })),
  call('board_create', () => ({ name: 'Checks', cards: [{ key: '7', title: 'x' }] })),
  call('board_create', () => ({ name: 'Checks', cards: [{ link: 'javascript:alert(1)' }] })),
  call('board_create', () => ({ name: 'Checks', cards: [{ text: 'x', shape: 'star' }] })),
  call('board_create', () => ({ name: 'Checks', cards: [{ image: `${'a'.repeat(40)}.png` }] })),
  call('board_create', () => ({ name: 'Checks', project: 'Lanch', cards: [{ title: 'x' }] })),
  call('board_add', (s) => ({ id: s.agentBoard })),
  call('board_add', (s) => ({ id: s.agentBoard, arrows: [{ from: 'review', to: 'cscope' }] })),
  call('board_add', (s) => ({ id: s.agentBoard, cards: [{ key: 'cscope', title: 'Clash' }] })),
  call('board_add', (s) => ({ id: s.agentBoard, cards: [{ image: '../etc/passwd' }] })),
  call('board_add', (s) => ({ id: s.agentBoard, cards: [{ image: `${'a'.repeat(40)}.png` }] })),
  call('board_image', (s) => ({ id: s.agentBoard, storageId: missing(540) })),
  call('board_image', (s) => ({ id: s.agentBoard, storageId: 'not-an-upload', title: 5 })),

  // Renaming, filing, archiving and restoring.
  call('board_update', (s) => ({ id: s.agentBoard, name: '  Agent launch plan  ' })),
  call('board_update', (s) => ({ id: s.agentBoard, name: '' })),
  call('board_update', (s) => ({ id: s.agentBoard, name: null })),
  call('board_update', (s) => ({ id: s.agentBoard, archived: 'yes' })),
  call('board_update', (s) => ({ id: s.agentBoard, project: 'Launch', name: 'Moved' })),
  call('file', (s) => ({ board: s.agentBoard, folder: 'Plans' })),
  call('file', () => ({ board: 'Nope', project: 'Agent boards', folder: 'Plans' })),
  call('boards', () => ({ project: 'Agent boards', folder: 'Plans' })),
  call('board_update', (s) => ({ id: s.agentBoard, archived: true })),
  call('board_read', (s) => ({ id: s.agentBoard })),
  call('board_update', (s) => ({ id: s.agentBoard, archived: false, project: '' })),
  call('board_update', (s) => ({ id: s.agentBoard, archived: false })),
  call('boards', () => ({ project: 'Agent boards' })),
];
