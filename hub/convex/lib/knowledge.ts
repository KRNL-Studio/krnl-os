import { fail } from './access';

export const MAX_LINKS = 500;
export const MAX_RELATIONS = 100;
export const MAX_DOCUMENT_DEPTH = 32;

export function pageSize(n: number) {
  if (!Number.isInteger(n) || n < 1 || n > 100) fail('bad_request', 'Page size must be 1–100');
  return n;
}

export function searchWords(query: string) {
  if (query.length > 500) fail('bad_request', 'Search is too long');
  const words = [
    ...new Set(
      query
        .normalize('NFKC')
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? [],
    ),
  ];
  if (words.length > 32) fail('bad_request', 'Search must contain at most 32 words');
  return words;
}

/** Whole tokens, with a prefix for the word being typed; never arbitrary substrings. */
export function matchesWords(text: string, words: string[]) {
  if (!words.length) return false;
  const remaining = new Set(words);
  for (const match of text
    .normalize('NFKC')
    .toLowerCase()
    .matchAll(/[\p{L}\p{N}]+/gu)) {
    for (const word of remaining) if (match[0].startsWith(word)) remaining.delete(word);
    if (!remaining.size) return true;
  }
  return false;
}

const TOKEN = /[\p{L}\p{N}]+/gu;

/**
 * How well a text answers the search words, from 0 to about 3. Each word's matches count with
 * BM25's saturation, so a page about a word beats one that mentions it once, and a long page
 * needs more mentions than a short one. A whole word counts more than a prefix, and the words
 * standing together as typed earn a bonus.
 */
export function relevance(text: string, words: string[]) {
  if (!words.length) return 0;
  const counts = new Map(words.map((word) => [word, 0]));
  let length = 0;
  let phrase = words.length > 1 ? 0 : -1;
  let found = false;
  for (const match of text.normalize('NFKC').toLowerCase().matchAll(TOKEN)) {
    const token = match[0];
    length++;
    for (const word of words) {
      if (token === word) counts.set(word, counts.get(word)! + 1);
      else if (token.startsWith(word)) counts.set(word, counts.get(word)! + 0.5);
    }
    // The words in order, next to each other: `phrase` is how many of them have been seen so far.
    if (phrase >= 0 && !found) {
      if (token.startsWith(words[phrase])) phrase++;
      else phrase = token.startsWith(words[0]) ? 1 : 0;
      if (phrase === words.length) found = true;
    }
  }
  const k1 = 1.2;
  const b = 0.75;
  const typical = 300;
  let total = 0;
  for (const count of counts.values())
    total += count ? (count * (k1 + 1)) / (count + k1 * (1 - b + (b * length) / typical)) : 0;
  return total / words.length + (found ? 0.8 : 0);
}

/** The engine indexes only the start of a long field: `SEARCH_INDEX_CHARS` in server/engine/sql.ts. */
export const INDEXED_CHARS = 100_000;

/**
 * The distinct words of a page past what the engine indexes, so a search can still find its end.
 * Undefined for a page short enough to be indexed whole. Words keep their first-seen order and stop
 * at the indexed length; only a page with that many distinct words past the start loses any.
 */
export function searchTail(markdown: string): string | undefined {
  if (markdown.length <= INDEXED_CHARS) return undefined;
  const seen = new Set<string>();
  let size = 0;
  // Start a little before the boundary so a word cut in two there is read whole.
  for (const match of markdown.slice(INDEXED_CHARS - 200).normalize('NFKC').toLowerCase().matchAll(TOKEN)) {
    if (seen.has(match[0])) continue;
    if (size + match[0].length + 1 > INDEXED_CHARS) break;
    seen.add(match[0]);
    size += match[0].length + 1;
  }
  return [...seen].join(' ');
}

/** Read user-facing text from rich blocks/board JSON, omitting ids and layout/style fields. */
export function richText(value: unknown): string {
  const out: string[] = [];
  const keys = new Set([
    'text',
    'title',
    'name',
    'caption',
    'description',
    'label',
    'content',
    'value',
    'items',
    'body',
    'boardName',
  ]);
  // Adjacent inline runs (bold, links, plain) form one word, so they are joined as they are read;
  // blocks, table cells, list items and separate strings each start a new line.
  let run = '';
  const flush = () => {
    if (run) out.push(run);
    run = '';
  };
  const inlineNode = (node: object) => {
    const type = (node as { type?: unknown }).type;
    return type === undefined || type === 'text' || type === 'link';
  };
  const visit = (node: unknown, depth: number, text = false) => {
    if (depth > 100) fail('bad_request', 'Content nesting is too deep to search');
    if (typeof node === 'string') {
      if (text) run += node;
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) {
        if (typeof child === 'string' || Array.isArray(child) || (child && typeof child === 'object' && !inlineNode(child))) flush();
        visit(child, depth + 1, text);
      }
      flush();
      return;
    }
    if (node && typeof node === 'object') {
      const inline = inlineNode(node);
      if (!inline) flush();
      for (const [key, child] of Object.entries(node)) visit(child, depth + 1, keys.has(key));
      if (!inline) flush();
    }
  };
  visit(value, 0, true);
  flush();
  return out.join('\n');
}

type BoardNode = Record<string, unknown>;
function boardObject(value: unknown): BoardNode {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('bad_request', 'Invalid board content');
  return value as BoardNode;
}
function boardList(value: unknown): BoardNode[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('bad_request', 'Invalid board content');
  for (const node of value) boardObject(node);
  return value as BoardNode[];
}
function findBoardNode(
  list: BoardNode[],
  id: unknown,
  depth = 0,
): { node: BoardNode; list: BoardNode[]; index: number } | null {
  if (depth > 100) fail('bad_request', 'Board nesting is too deep to search');
  for (let index = 0; index < list.length; index++) {
    const node = list[index];
    if (node.id === id) return { node, list, index };
    const found = findBoardNode(boardList(node.children), id, depth + 1);
    if (found) return found;
  }
  return null;
}
function setBoardFields(target: BoardNode, patch: unknown, unset?: unknown) {
  for (const [key, value] of Object.entries(boardObject(patch))) {
    // User supplied JSON keys never affect the server's object prototypes.
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  }
  // A change that removes a field lists it in `unset` (the canvas's unsetting()).
  for (const key of Array.isArray(unset) ? unset : []) if (typeof key === 'string' && Object.prototype.hasOwnProperty.call(target, key)) delete target[key];
}
function boardInsertion(index: unknown, length: number) {
  return typeof index === 'number' && Number.isFinite(index)
    ? Math.max(0, Math.min(Math.trunc(index), length))
    : length;
}

/** The board's text, with the changes made since its last snapshot. */
export function boardText(snapshot: string, operations: string[]) {
  return richText(replayBoard(snapshot, operations));
}

/** Mirrors the canvas's operations on cards, their components and arrows, so
 *  search and agents see additions, edits and deletions not yet in a snapshot. */
export function replayBoard(snapshot: string, operations: string[]): BoardNode {
  if (snapshot.length + operations.reduce((size, op) => size + op.length, 0) > 5_000_000) {
    fail('bad_request', 'Board changes are too large to search; save a board snapshot first');
  }
  let board: BoardNode;
  try {
    board = boardObject(JSON.parse(snapshot));
  } catch {
    fail('bad_request', 'Invalid board snapshot');
  }
  board.cards = boardList(board.cards);
  for (const encoded of operations) {
    let op: BoardNode;
    try {
      op = boardObject(JSON.parse(encoded));
    } catch {
      fail('bad_request', 'Invalid board change');
    }
    const cards = boardList(board.cards);
    const card = typeof op.cardId === 'string' ? findBoardNode(cards, op.cardId)?.node : undefined;
    if (card) card.components = boardList(card.components);
    const component = card && typeof op.cmpId === 'string' ? findBoardNode(boardList(card.components), op.cmpId) : null;
    switch (op.type) {
      case 'createCard': {
        const parent = op.parentId ? findBoardNode(cards, op.parentId)?.node : board;
        if (!parent) break;
        const key = op.parentId ? 'children' : 'cards';
        const list = boardList(parent[key]);
        list.splice(boardInsertion(op.index, list.length), 0, boardObject(op.card));
        parent[key] = list;
        // Undoing a deletion gives back the arrows that went with the card.
        const arrows = boardList(board.arrows);
        for (const entry of boardList(op.arrows)) {
          const restored = boardObject(entry);
          if (restored.arrow) arrows.splice(boardInsertion(restored.index, arrows.length), 0, boardObject(restored.arrow));
          else arrows.push(restored);
        }
        board.arrows = arrows;
        break;
      }
      case 'deleteCard': {
        const found = findBoardNode(cards, op.cardId);
        if (found) found.list.splice(found.index, 1);
        const end = (arrow: BoardNode, side: 'from' | 'to') => boardObject(arrow[side]).cardId;
        board.arrows = boardList(board.arrows).filter(
          (arrow) => end(boardObject(arrow), 'from') !== op.cardId && end(boardObject(arrow), 'to') !== op.cardId,
        );
        break;
      }
      case 'createArrow': {
        const arrows = boardList(board.arrows);
        arrows.splice(boardInsertion(op.index ?? arrows.length, arrows.length), 0, boardObject(op.arrow));
        board.arrows = arrows;
        break;
      }
      case 'deleteArrow':
        board.arrows = boardList(board.arrows).filter((arrow) => boardObject(arrow).id !== op.arrowId);
        break;
      case 'addComponent': {
        if (!card) break;
        const parent = op.parentCmpId ? findBoardNode(boardList(card.components), op.parentCmpId)?.node : card;
        if (!parent) break;
        const key = op.parentCmpId ? 'children' : 'components';
        const list = boardList(parent[key]);
        list.splice(boardInsertion(op.index, list.length), 0, boardObject(op.component));
        parent[key] = list;
        break;
      }
      case 'removeComponent':
        if (component) component.list.splice(component.index, 1);
        break;
      case 'patchComponent':
        if (component) setBoardFields(component.node, op.patch, op.unset);
        break;
      case 'placeComponent': {
        if (!card || !component) break;
        component.list.splice(component.index, 1);
        const parent = op.parentCmpId ? findBoardNode(boardList(card.components), op.parentCmpId)?.node : null;
        const target = parent ?? card,
          key = parent ? 'children' : 'components';
        const list = boardList(target[key]);
        list.splice(boardInsertion(op.index, list.length), 0, component.node);
        target[key] = list;
        break;
      }
      case 'moveComponent': {
        if (!component) break;
        component.list.splice(component.index, 1);
        component.list.splice(boardInsertion(op.to, component.list.length), 0, component.node);
        break;
      }
      case 'setBoard':
        setBoardFields(board, op.patch, op.unset);
        break;
      case 'setChrome':
      case 'moveCards':
      case 'moveCard':
      case 'resizeCard':
      case 'setTheme':
      case 'noop':
        break;
      default:
        fail('bad_request', 'Unsupported board change; save a board snapshot before searching');
    }
  }
  return board;
}

export function markdownText(markdown: string) {
  return markdown
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[#>*_`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function snippet(text: string, words: string[]) {
  // Search callers already supply readable Markdown or rich-block text. Keep
  // literal code such as <Widget> here: stripping tags would remove the evidence.
  const plain = text.replace(/\s+/g, ' ').trim();
  // Use the most specific prefix at a token boundary. A substring in an earlier
  // unrelated word ("river" inside "driver") is not evidence for the hit.
  const longest = [...words].sort((a, b) => b.length - a.length)[0];
  let at = 0;
  if (longest)
    for (const match of plain.matchAll(/[\p{L}\p{N}]+/gu)) {
      if (match[0].normalize('NFKC').toLowerCase().startsWith(longest)) {
        at = match.index!;
        break;
      }
    }
  const start = Math.max(0, at - 60);
  return (start ? '…' : '') + plain.slice(start, start + 260) + (plain.length > start + 260 ? '…' : '');
}

export function tags(value: string[] | undefined) {
  if (value === undefined) return undefined;
  if (value.length > 50 || value.some((tag) => tag.length > 100 || !tag.trim())) {
    fail('bad_request', 'Use at most 50 nonempty tags, each at most 100 characters');
  }
  return [...new Set(value.map((tag) => tag.trim()))];
}

export function reviewDate(value: number | null | undefined) {
  if (value !== undefined && value !== null && (!Number.isFinite(value) || value < 0)) {
    fail('bad_request', 'Invalid review date');
  }
  return value ?? undefined;
}

export function internalDocTargets(markdown: string, blocks?: unknown[]) {
  const targets = new Set<string>();
  const text = markdown + (blocks ? '\n' + JSON.stringify(blocks) : '');
  for (const match of text.matchAll(/(?:\/docs\/|atlas:\/\/doc\/)([a-zA-Z0-9]+)/g)) targets.add(match[1]);
  if (targets.size > MAX_LINKS) fail('bad_request', `A document may link to at most ${MAX_LINKS} pages`);
  return targets;
}
