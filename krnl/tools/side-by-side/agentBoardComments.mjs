/* agentBoardComments: the agent's board comment actions (agentApi.ts board_comments, board_comment and
   board_comment_delete, which call boardComments.ts), on a board of their own in a project of their own,
   with two device keys of their own: one that edits boards and one that may only look at them. No step
   starts a run.

   The board is made by boards:create from a document whose cards have fixed ids, so every card a call
   names is the same on both sides. A comment's id is paired by the order each side gave it, and its time
   is a clock reading. The run's person replies once in the agent's thread, so the agent's next reply
   leaves an item in their inbox; removing the thread at the end takes that item with it. Nothing is left
   out: every answer here pairs. */

import { agent, m, mayFail, missing } from './lib.mjs';

const BOT = 'Board Commenter';
const LOOKER = 'Board Looker';
/** One agent API call by BOT, with this module's key that edits boards. */
const call = (action, args = () => ({}), keep, pick) =>
  agent(action, (s) => ({ key: s.commentsKey, agent: BOT, args: args(s) }), keep, pick);
/** One agent API call by LOOKER, whose key may only look at boards. */
const look = (action, args = () => ({})) => agent(action, (s) => ({ key: s.lookerKey, agent: LOOKER, args: args(s) }));
const result = (field) => (v) => v.result[field];
const comment = (args, keep, pick) => call('board_comment', args, keep, pick);

const NO_BOARD = missing(10003);
const NO_COMMENT = missing(10390);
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
  id: 'side-agent-comments',
  name: 'Comment board',
  theme: 'paper',
  links: [],
  arrows: [],
  cards: [card('c1', 0, 'Scope'), card('c2', 400, 'Build')],
});
const lookOnly = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'view', agents: 'edit' };

export default [
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Side by side board comments' }), 'commentsKey', (v) => v.key)),
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Side by side board looker', perms: lookOnly }), 'lookerKey', (v) => v.key)),
  call('checkin', () => ({ doing: 'Checking board comments side by side' })),
  look('checkin', () => ({ doing: 'Looking at board comments side by side' })),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Agent comments' }), 'acProject'),
  m('boards:create', (s) => ({ workspaceId: s.ws, projectId: s.acProject, name: 'Comment board', board: document }), 'acBoard'),
  call('board_comments', (s) => ({ id: s.acBoard })),
  call('board_comments', () => ({ id: 'comment board', project: 'Agent comments' })),

  // A thread on a card, a person's reply in it, and the agent's reply that resolves it (boardComments.test.ts:207).
  mayFail(comment((s) => ({ id: s.acBoard, card: 'c2', text: 'Who builds this?' }), 'acThread', result('thread'))),
  comment((s) => ({ id: s.acBoard, card: 'gone', text: 'x' })),
  comment((s) => ({ id: s.acBoard, card: 'c2', resolved: true })),
  comment((s) => ({ thread: s.acThread })),
  mayFail(m('boardComments:reply', (s) => ({ threadId: s.acThread, body: 'Eve does' }), 'acPersonReply')),
  mayFail(comment((s) => ({ thread: s.acThread, text: 'Thanks', resolved: true }), 'acReply', result('id'))),
  call('board_comments', (s) => ({ id: s.acBoard })),
  call('board_comments', (s) => ({ id: s.acBoard, card: 'c1' })),
  call('board_comments', (s) => ({ id: s.acBoard, card: 'c2' })),
  call('board_comments', (s) => ({ id: s.acBoard, card: '' })),

  // Resolving twice, opening again, and a reply that opens a resolved thread.
  comment((s) => ({ thread: s.acThread, resolved: true })),
  comment((s) => ({ thread: s.acThread, resolved: false })),
  call('board_comments', (s) => ({ id: s.acBoard })),
  comment((s) => ({ thread: s.acThread, resolved: true })),
  comment((s) => ({ thread: s.acThread, text: 'One more thing' })),
  call('board_comments', (s) => ({ id: s.acBoard })),
  mayFail(comment((s) => ({ id: s.acBoard, card: 'c1', text: '  Is the scope too wide?  ' }), 'acSecond', result('thread'))),
  call('board_comments', (s) => ({ id: s.acBoard })),

  // board_comment's refusals in a thread, in the order they are checked.
  comment(() => ({ thread: 5, resolved: 'yes' })),
  comment((s) => ({ thread: s.acThread, resolved: null })),
  comment(() => ({ thread: 5 })),
  comment(() => ({ thread: 'nonsense', text: 'x' })),
  comment(() => ({ thread: NO_COMMENT, text: 'x' })),
  comment((s) => ({ thread: s.acReply, text: 'A reply is not a thread' })),
  comment((s) => ({ thread: s.acBoard, text: 5 })),
  comment((s) => ({ thread: s.acThread, text: 5 })),
  comment((s) => ({ thread: s.acThread, text: 'x'.repeat(10001) })),
  comment((s) => ({ thread: s.acThread, text: '' })),
  comment((s) => ({ thread: s.acThread, text: '   ' })),
  comment(() => ({ thread: '', resolved: true })),

  // And on a card.
  comment(() => ({ card: 'c1', text: 'x' })),
  comment(() => ({ id: 'Nope', project: 'Agent comments', card: 'c1', text: 'x' })),
  comment(() => ({ id: NO_BOARD, card: 'c1', text: 'x' })),
  comment((s) => ({ id: s.acBoard })),
  comment((s) => ({ id: s.acBoard, card: 'c'.repeat(65) })),
  comment((s) => ({ id: s.acBoard, card: 'c 1' })),
  comment((s) => ({ id: s.acBoard, card: 'c2' })),
  comment((s) => ({ id: s.acBoard, card: 'c2', text: 'x'.repeat(10001) })),
  comment((s) => ({ id: s.acBoard, card: 'c2', text: '  ' })),

  // board_comments' refusals.
  call('board_comments', () => ({})),
  call('board_comments', () => ({ id: NO_BOARD })),
  call('board_comments', (s) => ({ id: s.acBoard, card: 5 })),
  call('board_comments', (s) => ({ id: s.acBoard, card: 'c'.repeat(65) })),

  // A key that may only look at boards reads the threads and is refused the rest.
  look('board_comments', (s) => ({ id: s.acBoard })),
  look('board_comment', (s) => ({ id: s.acBoard, card: 'c1', text: 'x' })),
  look('board_comment', (s) => ({ thread: s.acThread, text: 'x' })),
  look('board_comment', (s) => ({ thread: s.acThread, resolved: false })),
  look('board_comment_delete', (s) => ({ comment: s.acThread })),

  // board_comment_delete: what it refuses, a person's reply removed by an agent that edits the board,
  // and a thread that takes its replies with it.
  call('board_comment_delete', () => ({})),
  call('board_comment_delete', () => ({ comment: 'nonsense' })),
  call('board_comment_delete', () => ({ comment: NO_COMMENT })),
  call('board_comment_delete', (s) => ({ comment: s.acBoard })),
  call('board_comment_delete', (s) => ({ comment: s.acPersonReply })),
  call('board_comments', (s) => ({ id: s.acBoard })),
  call('board_comment_delete', (s) => ({ comment: s.acThread })),
  call('board_comment_delete', (s) => ({ comment: s.acThread })),
  call('board_comments', (s) => ({ id: s.acBoard })),

  // An archived board is not there, by any of the three.
  m('boards:update', (s) => ({ boardId: s.acBoard, archived: true })),
  call('board_comments', (s) => ({ id: s.acBoard })),
  comment((s) => ({ id: s.acBoard, card: 'c1', text: 'x' })),
  comment((s) => ({ thread: s.acSecond, text: 'x' })),
  comment((s) => ({ thread: s.acSecond, resolved: true })),
  call('board_comment_delete', (s) => ({ comment: s.acSecond })),
  m('boards:update', (s) => ({ boardId: s.acBoard, archived: false })),
  call('board_comment_delete', (s) => ({ comment: s.acSecond })),
  call('board_comments', (s) => ({ id: s.acBoard })),
];
