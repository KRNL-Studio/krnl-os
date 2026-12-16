/* Boards own their project and folder. No step starts a run or changes shared folders. Every board
   is made from a given document: a starter board's id is random on both backends, and boards:list
   answers it as `key`. boards:uploadUrl is left out too: its one-use URL carries a token. Both are
   covered by the Rust tests. */
import { m, q, missing } from './lib.mjs';
const document = JSON.stringify({ id: 'side-board', name: 'Side plan', theme: 'paper', links: [], arrows: [], cards: [] });
const noop = (hid) => ({ hid, label: hid, op: '{"type":"noop"}', inv: '{"type":"noop"}' });
const splitPrefix = 'p'.repeat(79);
const splitLabel = `${splitPrefix}😀`;
const splitName = `${'n'.repeat(119)}😀`;
const deep = '['.repeat(300) + ']'.repeat(300);
// A fixture time greater than the operations on both backends, so the saved value can be compared exactly.
const snapshotAt = Number.MAX_SAFE_INTEGER - 1;
// A place or size that is not a number, in a board.
const badPlaces = JSON.stringify({ id: 'side-board', cards: [{ id: 'c1', x: 0, y: 0, components: [{ id: 'w1', kind: 'widget', height: '"><b>x</b>' }] }] });
const boundary = `{"id":"side-board","cards":[],"metadata":${'['.repeat(200)}0${']'.repeat(200)}}`;
export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Board checks' }), 'boardsProject'),
  m('folders:create', (s) => ({ projectId: s.boardsProject, name: 'Board folder' }), 'boardsFolder'),
  m('boards:create', (s) => ({ workspaceId: s.ws, projectId: s.boardsProject, name: 'Side plan', board: document }), 'boardsPlan'),
  q('boards:list', (s) => ({ workspaceId: s.ws, projectId: s.boardsProject })),
  q('boards:load', (s) => ({ boardId: s.boardsPlan })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop('one'), noop('two')] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop('good-not-written'), { ...noop('bad'), op: '{' }] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [{ ...noop('bad-type'), op: '{"type":"explode"}' }] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [{ ...noop('bad-inverse'), inv: '[]' }] })),
  // A place or size that is not a number is refused, in a change and in its inverse; numbers and null pass.
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop('good-before-bad-place'), { ...noop('bad-height'), op: '{"type":"patchComponent","cardId":"c1","cmpId":"w1","patch":{"height":"300"}}' }] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [{ ...noop('bad-place-inverse'), inv: '{"type":"resizeCard","cardId":"c1","width":{"mode":"fixed","value":[1]}}' }] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [{ ...noop('bad-place-far'), op: '{"type":"moveCard","cardId":"c1","x":100000000,"y":0}' }] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [{ ...noop('bad-measured'), op: '{"type":"createCard","parentId":"c1","card":{"id":"n1","_w":"x","_h":1}}' }] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [{ ...noop('number-place'), op: '{"type":"moveCard","cardId":"c1","x":-40.5,"y":null}' }] })),
  // Raw JSONB lookup refuses NUL hids. Also covers retry and rollback after a valid staged op.
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop('o\0ne'), noop('o\0ne')] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop('o\0ne')] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop('before-nul-not-written'), noop('o\0ne')] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop('o\0ne'), { ...noop('invalid-before-lookup'), inv: '{' }] })),
  // Slicing the emoji after 79 units leaves a lone surrogate, refused by the JSONB lookup.
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop(splitPrefix)] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop(`${splitPrefix}😀`), noop(`${splitPrefix}😀`)] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop(`${splitPrefix}😀`)] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop('before-surrogate-not-written'), noop(`${splitPrefix}😀`)] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop(`${splitPrefix}😀`), { ...noop('invalid-before-surrogate'), inv: '{' }] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [{ ...noop('deep'), op: `{"type":"noop","metadata":${deep}}` }] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop('one')] })),
  // A sent ID skips its invalid sliced label; new IDs validate labels only at insertion.
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [{ ...noop('one'), label: splitLabel }] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [{ ...noop('bad-label'), label: splitLabel }] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [noop('before-bad-label'), { ...noop('bad-label'), label: splitLabel }] })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [{ ...noop('bad-label'), label: splitLabel }, { ...noop('bad-label-json-order'), inv: '{' }] })),
  m('boards:create', (s) => ({ workspaceId: s.ws, name: splitName })),
  m('boards:create', (s) => ({ workspaceId: s.ws, name: splitName, board: '{' })),
  m('boards:update', (s) => ({ boardId: s.boardsPlan, name: splitName, archived: true })),
  q('boards:ops', (s) => ({ boardId: s.boardsPlan, after: 0 }), 'boardsAt', (v) => v.at(-1)._creationTime),
  q('boards:history', (s) => ({ boardId: s.boardsPlan, at: s.boardsAt })),
  m('boards:saveSnapshot', (s) => ({ boardId: s.boardsPlan, board: badPlaces, at: snapshotAt })),
  m('boards:saveSnapshot', (s) => ({ boardId: s.boardsPlan, board: document, at: snapshotAt })),
  m('boards:saveSnapshot', (s) => ({ boardId: s.boardsPlan, board: boundary, at: snapshotAt })),
  q('boards:load', (s) => ({ boardId: s.boardsPlan })),
  q('knowledge:search', (s) => ({
    workspaceId: s.ws, projectId: s.boardsProject, q: 'Side plan', type: 'board',
    paginationOpts: { numItems: 10, cursor: null },
  })),
  // Older malformed snapshots are ignored before JSON validation.
  m('boards:saveSnapshot', (s) => ({ boardId: s.boardsPlan, board: '{', at: -1 })),
  m('boards:update', (s) => ({ boardId: s.boardsPlan, name: 'Renamed plan' })),
  m('boards:update', (s) => ({ boardId: s.boardsPlan, archived: true })),
  q('boards:archived', (s) => ({ workspaceId: s.ws, projectId: s.boardsProject })),
  q('boards:list', (s) => ({ workspaceId: s.ws, projectId: s.boardsProject })),
  q('boards:load', (s) => ({ boardId: s.boardsPlan })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [] })),
  m('boards:update', (s) => ({ boardId: s.boardsPlan, archived: false })),
  m('folders:file', (s) => ({ kind: 'board', id: s.boardsPlan, folderId: s.boardsFolder })),
  q('folders:contents', (s) => ({ projectId: s.boardsProject })),
  m('folders:file', (s) => ({ kind: 'board', id: s.boardsPlan, folderId: null })),
  q('presence:boardRoom', (s) => ({ boardId: s.boardsPlan })),
  q('boards:media', (s) => ({ boardId: s.boardsPlan })),
  m('boards:addMedia', (s) => ({ boardId: s.boardsPlan, name: 'bad', storageId: missing(540) })),
  m('boards:addMedia', (s) => ({ boardId: s.boardsPlan, name: '0123456789abcdef.png', storageId: missing(540) })),
  m('boards:create', (s) => ({ workspaceId: s.ws, projectId: missing(10012) })),
  m('boards:create', (s) => ({ workspaceId: s.ws, folderId: s.boardsFolder })),
  m('boards:create', (s) => ({ workspaceId: s.ws, board: '{' })),
  m('boards:create', (s) => ({ workspaceId: s.ws, board: badPlaces })),
  m('boards:create', (s) => ({ workspaceId: s.ws, board: `{"cards":[],"metadata":${deep}}` })),
  m('boards:create', (s) => ({ workspaceId: s.ws, board: 'x'.repeat(900001) })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: Array.from({ length: 201 }, () => noop('many')) })),
  m('boards:appendOps', (s) => ({ boardId: s.boardsPlan, ops: [{ ...noop('large'), op: 'x'.repeat(200001) }] })),
  m('boards:saveSnapshot', (s) => ({ boardId: s.boardsPlan, board: '{', at: Number.MAX_SAFE_INTEGER })),
  m('boards:saveSnapshot', (s) => ({ boardId: s.boardsPlan, board: `{"cards":[],"metadata":${deep}}`, at: Number.MAX_SAFE_INTEGER })),
  m('boards:saveSnapshot', (s) => ({ boardId: s.boardsPlan, board: 'x'.repeat(900001), at: Number.MAX_SAFE_INTEGER })),
  m('boards:update', () => ({ boardId: missing(10003), name: 'Gone' })),
];
