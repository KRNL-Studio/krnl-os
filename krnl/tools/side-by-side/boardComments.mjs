/* boardComments: comments on a board's cards, by four people in a workspace of their own, so the setup's
   workspace and its inbox stay as later scripts expect. Bco owns the workspace and its board (made from a
   given document, as boards.mjs makes one: a starter board's id is random); Bcm may comment, Bcv may only
   look and Bce edits. The run's person is in none of it. Each function's answers and refusals, who may
   remove what, a reply opening a resolved thread again, and the items a reply or a mention leaves.

   Those items are counted with inbox:unreadCount and not listed: an item's source key names the board by
   its id inside the text (`board:<id>:<card>`), and the runner reads ids inside text only for the tables
   it names, which boards are not. inbox.rs's board source is covered by the Rust tests
   (board_comments/tests.rs), as is a card's name in an item's title. */

import { by, m, missing, q, signIn } from './lib.mjs';

const bco = (s) => by('bco', s);
const bcm = (s) => by('bcm', s);
const bcv = (s) => by('bcv', s);
const bce = (s) => by('bce', s);
const card = (id, x, words) => ({
  id,
  x,
  y: 0,
  width: { mode: 'fixed', value: 300 },
  height: { mode: 'hug' },
  chrome: { background: true, border: true, fill: 'white' },
  components: [{ id: `k${id}`, kind: 'text', text: words }],
  children: [],
});
const document = JSON.stringify({
  id: 'comment-board',
  name: 'Comment plan',
  theme: 'paper',
  links: [],
  arrows: [],
  cards: [card('c1', 0, 'Scope'), card('c2', 400, 'Build')],
});
const perms = (boards) => ({ chat: 'edit', issues: 'edit', docs: 'edit', boards, agents: 'view' });
/** Who's member id in Bco's workspace, from the list kept as `bcPeople`. */
const idIn = (who) => (s) => s.bcPeople.find((p) => p.member.name.toLowerCase().endsWith(who)).member._id;
const NO_BOARD = missing(10003);
const NO_COMMENT = missing(10390);

const list = () => q('boardComments:list', (s) => ({ boardId: s.bcBoard }));
const add = (cardId, body, keep) => m('boardComments:add', (s) => ({ boardId: s.bcBoard, cardId, body }), keep);
const reply = (thread, body, keep) => m('boardComments:reply', (s) => ({ threadId: s[thread], body: typeof body === 'function' ? body(s) : body }), keep);
const resolve = (thread, resolved) => m('boardComments:resolve', (s) => ({ threadId: s[thread], resolved }));
const remove = (comment) => m('boardComments:remove', (s) => ({ commentId: s[comment] }));
const unread = () => q('inbox:unreadCount', (s) => ({ workspaceId: s.bcws }));

export default [
  signIn('bco'),
  bco(m('workspaces:create', () => ({ name: 'Comments' }), 'bcws')),
  bco(m('projects:create', (s) => ({ workspaceId: s.bcws, name: 'Comment checks' }), 'bcProject')),
  bco(m('boards:create', (s) => ({ workspaceId: s.bcws, projectId: s.bcProject, name: 'Comment plan', board: document }), 'bcBoard')),
  bco(list()),

  // A thread on a card, and what add refuses: the card's id first, then the board, then the words.
  bco(add('c1', '  Is the scope too wide?  ', 'bcThread')),
  bco(add('c 1', 'x')),
  bco(add('', 'x')),
  bco(add('c'.repeat(65), 'x')),
  bco(add('c'.repeat(64), 'A card id at its longest')),
  bco(add('c1', '   ')),
  bco(add('c1', 'x'.repeat(10001))),
  bco(m('boardComments:add', () => ({ boardId: NO_BOARD, cardId: 'c1', body: 'x' }))),
  bco(m('boardComments:add', () => ({ boardId: 'nonsense', cardId: 'c1', body: 'x' }))),
  bco(m('boardComments:add', (s) => ({ boardId: s.bcBoard, cardId: 'c1' }))),
  bco(list()),

  // Replies, resolving, and what they refuse.
  bco(reply('bcThread', 'And the export?', 'bcOwnReply')),
  bco(reply('bcOwnReply', 'A reply is not a thread')),
  bco(m('boardComments:reply', () => ({ threadId: NO_COMMENT, body: 'x' }))),
  bco(m('boardComments:resolve', () => ({ threadId: NO_COMMENT, resolved: true }))),
  bco(m('boardComments:remove', () => ({ commentId: NO_COMMENT }))),
  bco(resolve('bcThread', true)),
  bco(resolve('bcThread', true)),
  bco(list()),
  bco(resolve('bcThread', false)),
  bco(list()),

  // The run's person is not in the workspace: nothing to read, and every change refused.
  list(),
  add('c1', 'x'),
  reply('bcThread', 'x'),
  resolve('bcThread', true),
  remove('bcThread'),

  // Three more people, let in with a code: one who comments, one who looks, one who edits.
  bco(m('rooms:createCode', (s) => ({ workspaceId: s.bcws }), 'bcCode')),
  signIn('bcm'),
  bcm(m('rooms:enter', (s) => ({ code: s.bcCode.display }))),
  signIn('bcv'),
  bcv(m('rooms:enter', (s) => ({ code: s.bcCode.display }))),
  signIn('bce'),
  bce(m('rooms:enter', (s) => ({ code: s.bcCode.display }))),
  bco(q('members:list', (s) => ({ workspaceId: s.bcws }), 'bcPeople')),
  bco(m('members:setAccess', (s) => ({ memberId: idIn('bcm')(s), perms: perms('comment') }))),
  bco(m('members:setAccess', (s) => ({ memberId: idIn('bcv')(s), perms: perms('view') }))),
  bco(m('members:setAccess', (s) => ({ memberId: idIn('bce')(s), perms: perms('edit') }))),
  bcm(list()),
  bcv(list()),
  bce(list()),

  // Bcm replies: Bco, who started the thread, hears of it; Bcm does not.
  bcm(reply('bcThread', 'Cut the importer', 'bcmReply')),
  bco(unread()),
  bcm(unread()),
  bcm(resolve('bcThread', true)),
  bco(list()),
  // A reply opens it again, and a mention reads as a mention, to someone who may only look too.
  bco(reply('bcThread', (s) => `Agreed, <@${idIn('bcv')(s)}> and <@${idIn('bcm')(s)}> can you check?`)),
  bco(list()),
  bcv(unread()),
  bcm(unread()),

  // Bcv may only look.
  bcv(add('c2', 'Hi')),
  bcv(reply('bcThread', 'Hi')),
  bcv(resolve('bcThread', true)),

  // Who removes what: your own, anyone's for an editor, and the first comment takes its thread.
  bcm(add('c2', 'Another', 'bcmThread')),
  bcm(reply('bcmThread', 'And a reply')),
  bcm(remove('bcThread')),
  bcm(remove('bcmReply')),
  bce(remove('bcmThread')),
  bco(list()),

  // Someone who cannot see the board hears nothing, and an item from before goes out of sight with it.
  bco(m('members:setAccess', (s) => ({ memberId: idIn('bcv')(s), perms: perms('none') }))),
  bco(reply('bcThread', (s) => `Hello <@${idIn('bcv')(s)}>`)),
  bcv(list()),
  bcv(unread()),
  bco(m('members:setAccess', (s) => ({ memberId: idIn('bcv')(s), perms: perms('view') }))),
  bcv(unread()),

  // Removing a thread removes what quotes it.
  bco(remove('bcThread')),
  bcv(unread()),
  bcm(unread()),
  bco(unread()),
  bco(list()),

  // An archived board is not there.
  bco(add('c1', 'Before it was archived', 'bcLast')),
  bco(m('boards:update', (s) => ({ boardId: s.bcBoard, archived: true }))),
  bco(list()),
  bco(add('c1', 'x')),
  bco(reply('bcLast', 'x')),
  bco(resolve('bcLast', false)),
  bco(remove('bcLast')),
];
