/*
 * The canvas's operations on a board, for the server. Each one changes the board exactly as the
 * canvas's OPS table does (public/canvas/app.js) and returns the same inverse, so search, board_read
 * and an agent's edits see the board a person sees, and an agent's change undoes like a person's.
 * tests/boardOpsParity.test.ts runs the canvas's own OPS next to these on the same boards.
 *
 * Where the canvas would throw (a card that is gone, a card with no chrome), it skips the op without
 * changing anything; `applyBoardOp` returns null there and changes nothing either. Fields named by the
 * op are written as own properties, so a key like "__proto__" never reaches an object's prototype.
 */
import { fail } from './access';
import { mergeText } from './textMerge';

export type BoardNode = Record<string, unknown>;

/** The longest board snapshot the server keeps. */
export const MAX_BOARD = 900_000;
/** The longest one op and its inverse may be together; a pasted image is a hash, not bytes. */
export const MAX_OP = 200_000;
export type BoardOp = BoardNode & { type: string };

const isObject = (value: unknown): value is BoardNode => !!value && typeof value === 'object' && !Array.isArray(value);
const list = (value: unknown): BoardNode[] => (Array.isArray(value) ? (value as BoardNode[]) : []);

function setField(target: BoardNode, key: string, value: unknown) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}
/** Object.assign, without the prototype setter. */
function assign(target: BoardNode, patch: unknown) {
  if (patch === null || patch === undefined) return;
  for (const [key, value] of Object.entries(patch)) setField(target, key, value);
}
/** An arrow joins two cards: an object with two ends, each naming a card. The canvas's arrowOk is the same. */
const arrowOk = (arrow: unknown): arrow is BoardNode =>
  isObject(arrow) && [arrow.from, arrow.to].every((end) => isObject(end) && typeof end.cardId === 'string');
/** The canvas's clamp for an insertion point: `null` or absent means the end. */
const clampAt = (index: unknown, length: number) =>
  index == null ? length : Math.max(0, Math.min(index as number, length));

type Found = { card: BoardNode; parent: BoardNode | null; list: BoardNode[] };
/** A card anywhere on the board, nested ones included (Atlas.find). */
export function findCard(
  board: BoardNode,
  id: unknown,
  cards: BoardNode[] = list(board.cards),
  parent: BoardNode | null = null,
  depth = 0,
): Found | null {
  if (depth > 100) fail('bad_request', 'Board nesting is too deep');
  for (const card of cards) {
    if (!isObject(card)) continue;
    if (card.id === id) return { card, parent, list: cards };
    const hit = findCard(board, id, list(card.children), card, depth + 1);
    if (hit) return hit;
  }
  return null;
}
const cardOf = (board: BoardNode, id: unknown) => (id ? (findCard(board, id)?.card ?? null) : null);

type FoundPart = { list: BoardNode[]; index: number; cmp: BoardNode };
/** A component on a card, inside toggles too (findCmp). */
export function findPart(card: BoardNode | null, cmpId: unknown): FoundPart | null {
  if (!card || !Array.isArray(card.components)) return null;
  const walk = (parts: BoardNode[], depth: number): FoundPart | null => {
    if (depth > 100) fail('bad_request', 'Board nesting is too deep');
    for (let index = 0; index < parts.length; index++) {
      const cmp = parts[index];
      if (!isObject(cmp)) continue;
      if (cmp.id === cmpId) return { list: parts, index, cmp };
      if (Array.isArray(cmp.children)) {
        const hit = walk(cmp.children as BoardNode[], depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(card.components as BoardNode[], 0);
}
/** The component whose children are `parts`, if any (allCmps(...).find). */
function ownerOf(card: BoardNode, parts: BoardNode[]): BoardNode | null {
  const walk = (items: BoardNode[]): BoardNode | null => {
    for (const cmp of items) {
      if (!isObject(cmp) || !Array.isArray(cmp.children)) continue;
      if (cmp.children === parts) return cmp;
      const hit = walk(cmp.children as BoardNode[]);
      if (hit) return hit;
    }
    return null;
  };
  return walk(list(card.components));
}
const childrenOf = (cmp: BoardNode) => {
  if (!Array.isArray(cmp.children)) setField(cmp, 'children', []);
  return cmp.children as BoardNode[];
};
const noop = (): BoardOp => ({ type: 'noop' });
/** The keys an op removes: its `unset` list (the canvas's unsetting()). */
const unsetOf = (op: BoardNode): string[] =>
  Array.isArray(op.unset) ? op.unset.filter((key): key is string => typeof key === 'string') : [];
/** Removes each key an op unsets, as an own property only. */
function drop(target: BoardNode, keys: string[]) {
  for (const key of keys) if (Object.prototype.hasOwnProperty.call(target, key)) delete target[key];
}
/** The canvas's unsetting(): a key with no value before goes in `unset` rather than in `patch` as
 *  undefined, which JSON would drop, so undoing it removes the key again. */
function unsetting(op: BoardOp & { patch: BoardNode }, extra: string[] = []): BoardOp {
  const gone = new Set([...unsetOf(op), ...extra]);
  for (const [key, value] of Object.entries(op.patch)) {
    if (value === undefined) {
      delete op.patch[key];
      gone.add(key);
    }
  }
  if (gone.size) op.unset = [...gone];
  else delete op.unset;
  return op;
}

const APPLY: Record<string, (board: BoardNode, op: BoardNode) => BoardOp | null> = {
  setChrome(board, op) {
    const card = cardOf(board, op.cardId);
    if (!card || !isObject(card.chrome)) return null;
    const chrome = card.chrome;
    const before = { ...chrome };
    assign(chrome, op.patch);
    drop(chrome, unsetOf(op));
    const keys = [...(isObject(op.patch) ? Object.keys(op.patch) : []), ...unsetOf(op)];
    return unsetting(
      { type: 'setChrome', cardId: op.cardId, patch: before },
      keys.filter((key) => !Object.prototype.hasOwnProperty.call(before, key)),
    );
  },
  moveCards(board, op) {
    if (!Array.isArray(op.moves) || !op.moves.every(isObject)) return null;
    const moves = op.moves;
    const before = moves.flatMap((m) => {
      const card = cardOf(board, m.cardId);
      return card ? [{ cardId: m.cardId, x: card.x, y: card.y }] : [];
    });
    for (const m of moves) {
      const card = cardOf(board, m.cardId);
      if (card) {
        setField(card, 'x', m.x);
        setField(card, 'y', m.y);
      }
    }
    return { type: 'moveCards', moves: before };
  },
  moveCard(board, op) {
    const card = cardOf(board, op.cardId);
    if (!card) return null;
    const before = { x: card.x, y: card.y };
    setField(card, 'x', op.x);
    setField(card, 'y', op.y);
    return { type: 'moveCard', cardId: op.cardId, ...before };
  },
  resizeCard(board, op) {
    const card = cardOf(board, op.cardId);
    if (!card) return null;
    const before = { width: { ...(card.width as object) }, height: { ...(card.height as object) } };
    if (op.width) setField(card, 'width', { ...op.width });
    if (op.height) setField(card, 'height', { ...op.height });
    return { type: 'resizeCard', cardId: op.cardId, ...before };
  },
  addComponent(board, op) {
    const card = cardOf(board, op.cardId);
    if (!card) return noop();
    if (!isObject(op.component) || !Array.isArray(card.components)) return null;
    // A toggle is a container, so a component can be added inside one. A toggle that is not there means the card.
    const parent = op.parentCmpId ? findPart(card, op.parentCmpId)?.cmp : null;
    const parts = parent ? childrenOf(parent) : (card.components as BoardNode[]);
    parts.splice((op.index == null ? parts.length : op.index) as number, 0, op.component);
    return { type: 'removeComponent', cardId: op.cardId, cmpId: op.component.id };
  },
  removeComponent(board, op) {
    const card = cardOf(board, op.cardId);
    const hit = findPart(card, op.cmpId);
    if (!card || !hit) return noop();
    const parent = ownerOf(card, hit.list);
    hit.list.splice(hit.index, 1);
    return {
      type: 'addComponent',
      cardId: op.cardId,
      parentCmpId: parent?.id ?? null,
      index: hit.index,
      component: hit.cmp,
    };
  },
  placeComponent(board, op) {
    const card = cardOf(board, op.cardId);
    const hit = findPart(card, op.cmpId);
    if (!card || !hit) return noop();
    const owner = ownerOf(card, hit.list);
    const from = { parentCmpId: owner?.id ?? null, index: hit.index };
    hit.list.splice(hit.index, 1);
    const parent = op.parentCmpId ? findPart(card, op.parentCmpId)?.cmp : null;
    const target = parent ? childrenOf(parent) : (card.components as BoardNode[]);
    target.splice(Math.max(0, Math.min(op.index as number, target.length)), 0, hit.cmp);
    return { type: 'placeComponent', cardId: op.cardId, cmpId: op.cmpId, ...from };
  },
  moveComponent(board, op) {
    const hit = findPart(cardOf(board, op.cardId), op.cmpId);
    if (!hit) return noop();
    const to = Math.max(0, Math.min(hit.list.length - 1, op.to as number));
    const from = hit.index;
    const [moved] = hit.list.splice(from, 1);
    hit.list.splice(to, 0, moved);
    return { type: 'moveComponent', cardId: op.cardId, cmpId: op.cmpId, to: from };
  },
  patchComponent(board, op) {
    const cmp = findPart(cardOf(board, op.cardId), op.cmpId)?.cmp;
    if (!cmp) return noop();
    const patch = isObject(op.patch) ? op.patch : {};
    const base = isObject(op.base) ? op.base : {};
    const before: BoardNode = {};
    for (const key of [...Object.keys(patch), ...unsetOf(op)]) setField(before, key, cmp[key]);
    // Text written from an older copy is merged with what others wrote since (KOB-101).
    const wrote: BoardNode = {};
    for (const [key, value] of Object.entries(patch)) {
      // undefined means "inherit", as on the canvas.
      if (value === undefined) {
        drop(cmp, [key]);
        continue;
      }
      const from = Object.prototype.hasOwnProperty.call(base, key) ? base[key] : undefined;
      const now = cmp[key];
      const merges = typeof value === 'string' && typeof from === 'string';
      setField(cmp, key, merges && typeof now === 'string' ? mergeText(from, now, value) : value);
      if (merges && typeof before[key] === 'string') setField(wrote, key, cmp[key]);
    }
    drop(cmp, unsetOf(op));
    const inverse = unsetting({ type: 'patchComponent', cardId: op.cardId, cmpId: op.cmpId, patch: before });
    if (Object.keys(wrote).length) inverse.base = wrote;
    return inverse;
  },
  createCard(board, op) {
    const cards = op.parentId ? cardOf(board, op.parentId)?.children : board.cards;
    if (!Array.isArray(cards)) return noop();
    if (!isObject(op.card) || typeof op.card.id !== 'string' || !op.card.id) return null;
    // Where it goes, not simply last: undoing a delete gives back the board that was there.
    cards.splice(clampAt(op.index, cards.length), 0, op.card);
    if (Array.isArray(op.arrows) && op.arrows.length) {
      if (!Array.isArray(board.arrows)) board.arrows = [];
      const arrows = board.arrows as unknown[];
      for (const entry of op.arrows as unknown[]) {
        // History written before an arrow carried its place holds bare arrows. One that does not join two
        // cards is left out.
        if (isObject(entry) && entry.arrow) {
          if (arrowOk(entry.arrow)) arrows.splice(Math.max(0, Math.min(entry.index as number, arrows.length)), 0, entry.arrow);
        } else if (arrowOk(entry)) arrows.push(entry);
      }
    }
    return { type: 'deleteCard', cardId: op.card.id };
  },
  deleteCard(board, op) {
    const found = findCard(board, op.cardId);
    if (!found) return noop();
    const index = found.list.indexOf(found.card);
    found.list.splice(index, 1);
    // Its arrows go with it, each with the place it held, so undo gives them back where they were.
    const arrows = Array.isArray(board.arrows) ? (board.arrows as unknown[]) : [];
    const orphaned: { index: number; arrow: unknown }[] = [];
    const end = (arrow: unknown, side: 'from' | 'to') =>
      isObject(arrow) && isObject(arrow[side]) ? arrow[side].cardId : undefined;
    for (let i = arrows.length - 1; i >= 0; i--) {
      const arrow = arrows[i];
      if (end(arrow, 'from') === op.cardId || end(arrow, 'to') === op.cardId) {
        orphaned.unshift({ index: i, arrow });
        arrows.splice(i, 1);
      }
    }
    board.arrows = arrows;
    return { type: 'createCard', parentId: found.parent?.id ?? null, index, card: found.card, arrows: orphaned };
  },
  createArrow(board, op) {
    if (!arrowOk(op.arrow)) return null;
    if (!Array.isArray(board.arrows)) board.arrows = [];
    const arrows = board.arrows as unknown[];
    arrows.splice(clampAt(op.index, arrows.length), 0, op.arrow);
    return { type: 'deleteArrow', arrowId: op.arrow.id };
  },
  deleteArrow(board, op) {
    const arrows = list(board.arrows);
    const i = arrows.findIndex((arrow) => isObject(arrow) && arrow.id === op.arrowId);
    if (i < 0) return noop();
    const [gone] = arrows.splice(i, 1);
    return { type: 'createArrow', index: i, arrow: gone };
  },
  // Boards had themes once. Old history still replays this; nothing reads it any more.
  setTheme(board, op) {
    const before = board.theme;
    board.theme = op.theme;
    return { type: 'setTheme', theme: before };
  },
  setBoard(board, op) {
    const before: BoardNode = {};
    for (const key of [...(isObject(op.patch) ? Object.keys(op.patch) : []), ...unsetOf(op)])
      setField(before, key, board[key]);
    assign(board, op.patch);
    drop(board, unsetOf(op));
    return unsetting({ type: 'setBoard', patch: before });
  },
  // The canvas's setFrame: one frame round some cards (KOB-105), whole, by its id.
  setFrame(board, op) {
    if (typeof op.frameId !== 'string' || (op.frame != null && !isObject(op.frame))) return null;
    const frames = Array.isArray(board.frames) ? (board.frames as unknown[]) : [];
    const i = frames.findIndex((f) => isObject(f) && f.id === op.frameId);
    const before = i < 0 ? null : frames[i];
    if (i >= 0) frames.splice(i, 1);
    if (op.frame)
      frames.splice(op.index == null ? (i < 0 ? frames.length : i) : clampAt(op.index, frames.length), 0, {
        ...op.frame,
        id: op.frameId,
      });
    board.frames = frames;
    return before
      ? { type: 'setFrame', frameId: op.frameId, frame: before, index: i }
      : { type: 'setFrame', frameId: op.frameId };
  },
  noop: () => noop(),
};

/** Every operation type the canvas applies, and so every type a stored op may have. */
export const BOARD_OP_TYPES: ReadonlySet<string> = new Set(Object.keys(APPLY));

/** Apply one op to `board` in place, as the canvas does. Returns its inverse, or null when the canvas
 *  would skip it (and then nothing changed). An op of a type the canvas does not know is refused. */
export function applyBoardOp(board: BoardNode, op: BoardNode): BoardOp | null {
  const apply =
    typeof op.type === 'string' && Object.prototype.hasOwnProperty.call(APPLY, op.type) ? APPLY[op.type] : null;
  if (!apply) fail('bad_request', 'Unsupported board change; save a board snapshot first');
  return apply(board, op);
}

/** Changes a board can carry before it must be saved: the most `replayBoard` reads. */
export const MAX_REPLAY_CHARS = 5_000_000;

/** A board as of its snapshot plus the ops since, the same board the canvas builds when it opens. */
const ID_OK = /^[A-Za-z0-9_-]{1,64}$/;
/** The canvas's safeIds(): an id it cannot use in a selector is rewritten when the board opens, and
 *  so are the changes that name it. Replay does the same, or a person's edit to card `c_1` would miss
 *  the `c.1` the snapshot still holds. */
function safeIds<T>(root: T): T {
  const pending: unknown[] = [root];
  while (pending.length) {
    const x = pending.pop();
    if (Array.isArray(x)) {
      for (const v of x) if (v && typeof v === 'object') pending.push(v);
    } else if (isObject(x)) for (const [k, v] of Object.entries(x)) {
      if (typeof v === 'string' && (k === 'id' || k.endsWith('Id')) && !ID_OK.test(v))
        setField(x, k, v.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || '_');
      else if (v && typeof v === 'object') pending.push(v);
    }
  }
  return root;
}

export function replayBoard(snapshot: string, operations: string[]): BoardNode {
  if (snapshot.length + operations.reduce((size, op) => size + op.length, 0) > MAX_REPLAY_CHARS) {
    fail('bad_request', 'Board changes are too large to read; open the board in KRNL OS to save it first');
  }
  // Saved snapshots may predate the write limit. Both decoding and ID normalisation can read them.
  const board: unknown = parseBoardSnapshot(snapshot, 'Invalid board snapshot');
  if (!isObject(board)) fail('bad_request', 'Invalid board content');
  if (board.cards !== undefined && !Array.isArray(board.cards)) fail('bad_request', 'Invalid board content');
  board.cards = list(board.cards);
  safeIds(board);
  for (const encoded of operations) {
    const op: unknown = parseBoardJson(encoded, 'Invalid board change');
    if (!isObject(op)) fail('bad_request', 'Invalid board change');
    applyBoardOp(board, safeIds(op));
  }
  return board;
}

/* Places and sizes go into the canvas's markup as numbers (style attributes, SVG points, the
   inspector's fields). The canvas forces them to numbers when a board opens (safePlaces in
   public/canvas/app.js); the server refuses a board or change that holds any other value, on the
   same keys: x, y, w, h and a card's measured _w and _h anywhere but inside a text field's marks, and
   width and height, either a number or an object whose `value` is one. A missing place (null) is
   allowed. */
const PLACE_KEYS = new Set(['x', 'y', 'w', 'h', '_w', '_h']);
const SIZE_KEYS = new Set(['width', 'height']);
/** The furthest a card may sit from the middle of a board, either way, in pixels. */
export const MAX_PLACE = 10_000_000;
const isPlace = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAX_PLACE;
/** Whether every place and size in a parsed board or op is a number the canvas can draw. */
export function placesAreNumbers(root: unknown): boolean {
  const pending: unknown[] = [root];
  while (pending.length) {
    const x = pending.pop();
    if (Array.isArray(x)) {
      for (const v of x) if (v && typeof v === 'object') pending.push(v);
      continue;
    }
    if (!isObject(x)) continue;
    for (const [k, v] of Object.entries(x)) {
      if (k === 'marks') continue;
      if (PLACE_KEYS.has(k)) {
        if (v != null && !isPlace(v)) return false;
      } else if (SIZE_KEYS.has(k)) {
        if (isObject(v)) {
          if (v.value != null && !isPlace(v.value)) return false;
        } else if (v != null && !isPlace(v)) return false;
      } else if (v && typeof v === 'object') pending.push(v);
    }
  }
  return true;
}
export const BAD_PLACE_OP = 'That change has a place or size that is not a number';
export const BAD_PLACE_BOARD = 'That board has a place or size that is not a number';

// Count only containers. A scalar leaf at the limit adds no nesting.
export const MAX_JSON_DEPTH = 201;
function boardDepth(text: string) {
  let depth = 0;
  let max = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') {
      quoted = true;
    } else if (c === '[' || c === '{') {
      max = Math.max(max, ++depth);
    } else if (c === ']' || c === '}') {
      depth = Math.max(0, depth - 1);
    }
  }
  return max;
}

export function assertBoardDepth(text: string, previous?: string) {
  const depth = boardDepth(text);
  if (depth > MAX_JSON_DEPTH && (previous === undefined || depth > boardDepth(previous)))
    fail('bad_request', 'Board nesting is too deep');
}

export function parseBoardJson(text: string, invalid: string) {
  assertBoardDepth(text);
  return parseBoardSnapshot(text, invalid);
}

export function parseBoardSnapshot(text: string, invalid: string) {
  try { return JSON.parse(text); } catch { fail('bad_request', invalid); }
}

/** Serialize a parsed board without putting its legacy nesting on the call stack. */
export function stringifyBoard(value: unknown, keepUndefined = false): string {
  type Entry = { value: unknown } | string;
  const pending: Entry[] = [{ value }];
  const out: string[] = [];
  while (pending.length) {
    const entry = pending.pop()!;
    if (typeof entry === 'string') { out.push(entry); continue; }
    const v = entry.value;
    if (Array.isArray(v)) {
      out.push('[');
      pending.push(']');
      for (let i = v.length - 1; i >= 0; i--) {
        if (i + 1 < v.length) pending.push(',');
        pending.push({ value: v[i] });
      }
    } else if (isObject(v)) {
      out.push('{');
      pending.push('}');
      const keys = Object.keys(v).filter((k) => keepUndefined || v[k] !== undefined);
      for (let i = keys.length - 1; i >= 0; i--) {
        if (i + 1 < keys.length) pending.push(',');
        pending.push({ value: v[keys[i]] }, `${JSON.stringify(keys[i])}:`);
      }
    } else out.push(JSON.stringify(v) ?? 'null');
  }
  return out.join('');
}

/** One card of a board as the list of boards draws it: a box with a label. */
type BoardPreviewBox = { x: number; y: number; w: number; h: number; label: string };

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
/** The first `n` UTF-16 units of a label, never half a character: the core's js_slice is the same. */
const head = (s: string, n: number) => {
  const cut = s.slice(0, n);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
};

/**
 * What the list of boards shows of one board: its key, how many cards it holds, and up to 24 of those cards
 * as boxes with a label. A snapshot is anyone's to write, so a value is read only when it has the type the
 * list shows. A card that is not an object, or has no numeric place, is left out; a size that is not a number
 * is the default; a label that is not text is empty. The Rust core's board_summary (boards.rs) is the same.
 */
export function boardSummary(board: unknown): { key: string; cards: number; preview: BoardPreviewBox[] } {
  const b = isObject(board) ? board : {};
  const cards = list(b.cards);
  const preview: BoardPreviewBox[] = [];
  for (const c of cards.slice(0, 24)) {
    if (!isObject(c) || !finite(c.x) || !finite(c.y)) continue;
    const size = (key: string, fallback: number) => {
      const box = c[key];
      const v = isObject(box) ? box.value : undefined;
      return finite(v) ? v : fallback;
    };
    const first = list(c.components)[0];
    const label = isObject(first) ? (text(first.text) ?? text(first.title) ?? '') : '';
    preview.push({
      x: c.x,
      y: c.y,
      w: Math.max(100, Math.min(760, size('width', 380))),
      h: Math.max(80, Math.min(500, size('height', 180))),
      label: head(label, 36),
    });
  }
  return { key: text(b.id) ?? '', cards: cards.length, preview };
}
