/*
 * Boards as agents write and read them (board_create, board_add, board_edit, board_image, board_read).
 *
 * An agent describes cards, arrows and edits in plain fields; this turns them into the canvas's own
 * operations (lib/boardOps.ts), applied to the board as it stands, so each one carries its true
 * inverse and undoes like a person's change. Every field is checked: a value that is wrong or too
 * long is refused with its path (`cards[2].title`), never cut short or ignored.
 */
import { fail } from './access';
import { applyBoardOp, findCard, findPart, MAX_BOARD, MAX_OP, type BoardNode, type BoardOp } from './boardOps';

export { MAX_BOARD };

const LIMITS = {
  key: 80,
  title: 300,
  text: 5000,
  code: 20000,
  item: 500,
  items: 50,
  url: 2000,
  parts: 40,
  depth: 3,
  cards: 200,
  arrows: 400,
  edits: 200,
};
const MIN_WIDTH = 180;
const MAX_WIDTH = 1200;
const MAX_HEIGHT = 4000;
const MAX_COORD = 1_000_000;
const DEFAULT_WIDTH = 380;

/** Card colours as stored, and the words people use for them. `ink` is from before there were six and shows grey. */
export const FILLS = ['white', 'butter', 'sage', 'sky', 'blush', 'paper'] as const;
const FILL_WORDS: Record<string, string> = {
  white: 'white',
  butter: 'butter',
  yellow: 'butter',
  sage: 'sage',
  green: 'sage',
  sky: 'sky',
  blue: 'sky',
  blush: 'blush',
  pink: 'blush',
  paper: 'paper',
  grey: 'paper',
  gray: 'paper',
  ink: 'paper',
};
const TEXT_SIZES = ['s', 'm', 'l'] as const;
/** Shapes for diagrams (KOB-104), with the size the canvas gives a new one: [width, height]. */
const SHAPES: Record<string, [number, number]> = { rectangle: [200, 110], ellipse: [200, 120], diamond: [220, 150] };
/** Parts whose words have a size (the canvas's TEXT_KINDS). */
const SIZED = new Set(['title', 'headline', 'text', 'bullets', 'checklist', 'quote', 'code', 'accordion', 'toggle']);
/** Parts with one piece of text, and how long it may be. */
const TEXT_PARTS: Record<string, number> = {
  title: LIMITS.title,
  headline: LIMITS.title,
  text: LIMITS.text,
  quote: LIMITS.text,
  code: LIMITS.code,
  toggle: LIMITS.title,
  accordion: LIMITS.title,
};
const PART_KINDS = [
  'title',
  'headline',
  'text',
  'quote',
  'code',
  'bullets',
  'checklist',
  'link',
  'image',
  'divider',
  'toggle',
  'board',
];
/** Board media is named by its content hash, like images pasted in the canvas. */
export const MEDIA_NAME = /^[a-f0-9]{16,64}\.(png|jpe?g|gif|webp)$/;

const MAX_FRAME_NAME = 80;
const LABELS: Record<string, string> = {
  setChrome: 'Card style',
  moveCard: 'Move card',
  resizeCard: 'Resize card',
  addComponent: 'Add component',
  removeComponent: 'Remove component',
  placeComponent: 'Move component',
  patchComponent: 'Edit component',
  createCard: 'Add card',
  deleteCard: 'Delete card',
  createArrow: 'Add arrow',
  deleteArrow: 'Remove arrow',
};

export const rid = (prefix: string) => prefix + Math.random().toString(36).slice(2, 12);

// ------------------------------------------------------------ checking fields

type Obj = Record<string, unknown>;
const isObject = (x: unknown): x is Obj => !!x && typeof x === 'object' && !Array.isArray(x);
const bad = (where: string, message: string): never => fail('bad_request', `${where}: ${message}`);
/** Over a limit, in the words every agent tool uses (KOB-63): `cards[1].title is 301 characters; the limit is 300`. */
const count = (n: number) => n.toLocaleString('en-GB');
const tooLong = (where: string, length: number, max: number): never =>
  fail('bad_request', `${where} is ${count(length)} characters; the limit is ${count(max)}`);
const tooMany = (where: string, length: number, max: number, hint = ''): never =>
  fail('bad_request', `${where} has ${count(length)} items; the limit is ${count(max)}${hint}`);
/** A value from the board or the agent, as text for a message. */
const plain = (x: unknown): string =>
  typeof x === 'string' ? x : typeof x === 'number' || typeof x === 'boolean' ? String(x) : (JSON.stringify(x) ?? '');
const shown = (x: unknown) =>
  typeof x === 'string' ? `"${x.length > 40 ? x.slice(0, 40) + '…' : x}"` : (JSON.stringify(x) ?? String(x));
const has = (o: Obj, k: string) => o[k] !== undefined && o[k] !== null;

function objectAt(x: unknown, where: string): Obj {
  if (!isObject(x))
    bad(where, `must be an object, not ${x === null ? 'null' : Array.isArray(x) ? 'a list' : typeof x}`);
  return x as Obj;
}
function onlyFields(o: Obj, where: string, allowed: readonly string[]) {
  for (const k of Object.keys(o))
    if (!allowed.includes(k)) bad(`${where}.${k}`, `not a field here. Use: ${allowed.join(', ')}`);
}
function textAt(o: Obj, k: string, where: string, max: number): string | undefined {
  if (!has(o, k)) return undefined;
  const x = o[k];
  if (typeof x !== 'string') bad(`${where}.${k}`, `must be text, not ${shown(x)}`);
  if ((x as string).length > max) tooLong(`${where}.${k}`, (x as string).length, max);
  return x as string;
}
function boolAt(o: Obj, k: string, where: string): boolean | undefined {
  if (!has(o, k)) return undefined;
  if (typeof o[k] !== 'boolean') bad(`${where}.${k}`, `must be true or false, not ${shown(o[k])}`);
  return o[k] as boolean;
}
function numberAt(o: Obj, k: string, where: string, min: number, max: number): number | undefined {
  if (!has(o, k)) return undefined;
  const x = o[k];
  if (typeof x !== 'number' || !Number.isFinite(x)) bad(`${where}.${k}`, `must be a number, not ${shown(x)}`);
  if ((x as number) < min || (x as number) > max)
    bad(`${where}.${k}`, `must be from ${min} to ${max} (it is ${plain(x)})`);
  return Math.round(x as number);
}
function listAt(o: Obj, k: string, where: string, max: number): unknown[] | undefined {
  if (!has(o, k)) return undefined;
  if (!Array.isArray(o[k])) bad(`${where}.${k}`, `must be a list, not ${shown(o[k])}`);
  const items = o[k] as unknown[];
  if (items.length > max) tooMany(`${where}.${k}`, items.length, max);
  return items;
}
function fillAt(o: Obj, k: string, where: string): string | undefined {
  if (!has(o, k)) return undefined;
  const word = typeof o[k] === 'string' ? o[k].trim().toLowerCase() : '';
  if (!Object.prototype.hasOwnProperty.call(FILL_WORDS, word))
    bad(`${where}.${k}`, `must be one of ${FILLS.join(', ')}, not ${shown(o[k])}`);
  return FILL_WORDS[word];
}
function sizeAt(o: Obj, k: string, where: string): 's' | 'm' | 'l' | undefined {
  if (!has(o, k)) return undefined;
  if (!(TEXT_SIZES as readonly unknown[]).includes(o[k])) bad(`${where}.${k}`, `must be s, m or l, not ${shown(o[k])}`);
  return o[k] as 's' | 'm' | 'l';
}
/** A shape's name; `none` too where a card can stop being one. */
function shapeAt(o: Obj, k: string, where: string, none = false): string | undefined {
  if (!has(o, k)) return undefined;
  const word = typeof o[k] === 'string' ? o[k].trim().toLowerCase() : '';
  if (!Object.prototype.hasOwnProperty.call(SHAPES, word) && !(none && word === 'none'))
    bad(
      `${where}.${k}`,
      `must be one of ${Object.keys(SHAPES).join(', ')}${none ? ' or none' : ''}, not ${shown(o[k])}`,
    );
  return word;
}
/** A width or height: pixels, or "hug" to fit the content. */
function extentAt(
  o: Obj,
  k: string,
  where: string,
  min: number,
  max: number,
): { mode: 'hug' } | { mode: 'fixed'; value: number } | undefined {
  if (!has(o, k)) return undefined;
  if (o[k] === 'hug') return { mode: 'hug' };
  return { mode: 'fixed', value: numberAt(o, k, where, min, max)! };
}
function itemsAt(
  o: Obj,
  k: string,
  where: string,
  ticks: boolean,
): { items: string[]; done: (boolean | undefined)[] } | undefined {
  const raw = listAt(o, k, where, LIMITS.items);
  if (!raw) return undefined;
  const items: string[] = [];
  const done: (boolean | undefined)[] = [];
  raw.forEach((x, i) => {
    const at = `${where}.${k}[${i}]`;
    if (typeof x === 'string') {
      if (x.length > LIMITS.item) tooLong(at, x.length, LIMITS.item);
      items.push(x);
      done.push(undefined);
      return;
    }
    if (!ticks) bad(at, `must be text, not ${shown(x)}`);
    const item = objectAt(x, at);
    onlyFields(item, at, ['text', 'done']);
    const text = textAt(item, 'text', at, LIMITS.item);
    if (text === undefined) bad(`${at}.text`, 'is required');
    items.push(text!);
    done.push(boolAt(item, 'done', at));
  });
  return { items, done };
}

function linkFrom(url: string, where: string, title?: string, description?: string) {
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    /* checked below */
  }
  if (!parsed || !/^https?:$/.test(parsed.protocol))
    bad(where, `must be a web address starting http:// or https://, not ${shown(url)}`);
  const host = parsed!.hostname.replace(/^www\./, '');
  return { url: parsed!.href, title: title || host, host, ...(description ? { description } : {}) };
}

// ------------------------------------------------------------ cards and parts

/** What the caller still has to look up for the parts it was given: board images and board links. */
export type PartLookups = {
  media: { name: string; where: string }[];
  boards: { part: Obj; ref: string; where: string }[];
};
export const newLookups = (): PartLookups => ({ media: [], boards: [] });

const PART_FIELDS = [
  'kind',
  'text',
  'items',
  'url',
  'title',
  'description',
  'image',
  'board',
  'open',
  'parts',
  'textSize',
];
/** Which fields each kind of part takes, besides kind and textSize. */
const PART_TAKES: Record<string, string[]> = {
  title: ['text'],
  headline: ['text'],
  text: ['text'],
  quote: ['text'],
  code: ['text'],
  bullets: ['items'],
  checklist: ['items'],
  link: ['url', 'title', 'description'],
  image: ['image'],
  divider: [],
  toggle: ['text', 'open', 'parts'],
  board: ['board'],
};

/** One part (a component) from an agent's {kind, …}. */
export function partFrom(spec: Obj, where: string, lookups: PartLookups, depth = 0): Obj {
  if (typeof spec.kind !== 'string' || !PART_KINDS.includes(spec.kind))
    bad(`${where}.kind`, `must be one of ${PART_KINDS.join(', ')}, not ${shown(spec.kind)}`);
  const kind = spec.kind as string;
  const takes = PART_TAKES[kind];
  onlyFields(spec, where, ['kind', ...takes, ...(SIZED.has(kind) ? ['textSize'] : [])]);
  const part: Obj = { id: rid('k'), kind };
  const size = sizeAt(spec, 'textSize', where);
  if (kind in TEXT_PARTS) {
    const text = textAt(spec, 'text', where, TEXT_PARTS[kind]);
    if (text === undefined) bad(`${where}.text`, 'is required');
    part.text = text;
  }
  if (kind === 'bullets' || kind === 'checklist') {
    const list = itemsAt(spec, 'items', where, kind === 'checklist');
    if (!list || !list.items.length) bad(`${where}.items`, 'needs at least one item');
    part.items = list!.items;
    if (kind === 'checklist') part.done = list!.done.map((d) => d === true);
  }
  if (kind === 'link') {
    const url = textAt(spec, 'url', where, LIMITS.url);
    if (url === undefined) bad(`${where}.url`, 'is required');
    Object.assign(
      part,
      linkFrom(
        url!,
        `${where}.url`,
        textAt(spec, 'title', where, LIMITS.title),
        textAt(spec, 'description', where, LIMITS.text),
      ),
    );
  }
  if (kind === 'image') {
    const name = textAt(spec, 'image', where, 80);
    if (name === undefined || !MEDIA_NAME.test(name))
      bad(`${where}.image`, 'must be a board media name from board_image or board_read');
    part.media = name;
    lookups.media.push({ name: name!, where: `${where}.image` });
  }
  if (kind === 'toggle') {
    part.open = boolAt(spec, 'open', where) ?? true;
    if (depth >= LIMITS.depth) bad(`${where}.parts`, `toggles nest at most ${LIMITS.depth} deep`);
    const inner = listAt(spec, 'parts', where, LIMITS.parts) ?? [];
    part.children = inner.map((p, i) =>
      partFrom(objectAt(p, `${where}.parts[${i}]`), `${where}.parts[${i}]`, lookups, depth + 1),
    );
  }
  if (kind === 'board') {
    const ref = textAt(spec, 'board', where, 120);
    if (!ref) bad(`${where}.board`, 'is required: a board id or name');
    // Filled in by the caller, which can check the agent may see that board.
    lookups.boards.push({ part, ref: ref!, where: `${where}.board` });
  }
  if (size && size !== 'm') part.textSize = size;
  return part;
}

const CARD_FIELDS = [
  'key',
  'title',
  'headline',
  'text',
  'bullets',
  'checklist',
  'quote',
  'code',
  'link',
  'image',
  'parts',
  'fill',
  'border',
  'bare',
  'shape',
  'textSize',
  'width',
  'x',
  'y',
];

export type NewCard = { card: Obj; key?: string };

/** A card as the canvas stores it, from an agent's description. With no x and y the canvas lays it out
 *  when it next opens, the way Tidy does. */
export function cardFrom(spec: Obj, where: string, lookups: PartLookups): NewCard {
  onlyFields(spec, where, CARD_FIELDS);
  const parts: Obj[] = [];
  // An empty string means the agent left that field out.
  const given = (k: string) => has(spec, k) && spec[k] !== '';
  const add = (kind: string, fields: Obj, at = where) => parts.push(partFrom({ kind, ...fields }, at, lookups));
  if (given('image')) add('image', { image: spec.image });
  for (const kind of ['title', 'headline', 'text'] as const)
    if (given(kind)) add(kind, { text: textAt(spec, kind, where, TEXT_PARTS[kind]) });
  for (const kind of ['bullets', 'checklist'] as const) {
    if (!given(kind)) continue;
    // Checked here, so a bad item is named as cards[i].bullets[j].
    const list = itemsAt(spec, kind, where, kind === 'checklist');
    if (!list!.items.length) bad(`${where}.${kind}`, 'needs at least one item');
    add(kind, {
      items: list!.items.map((text, i) => (kind === 'checklist' ? { text, done: list!.done[i] ?? false } : text)),
    });
  }
  for (const kind of ['quote', 'code'] as const)
    if (given(kind)) add(kind, { text: textAt(spec, kind, where, TEXT_PARTS[kind]) });
  if (given('link')) {
    const link = typeof spec.link === 'string' ? { url: spec.link } : objectAt(spec.link, `${where}.link`);
    onlyFields(link, `${where}.link`, ['url', 'title', 'description']);
    add('link', link, `${where}.link`);
  }
  const more = listAt(spec, 'parts', where, LIMITS.parts) ?? [];
  more.forEach((p, i) => parts.push(partFrom(objectAt(p, `${where}.parts[${i}]`), `${where}.parts[${i}]`, lookups)));
  if (!parts.length)
    bad(
      where,
      'a card needs at least one of title, headline, text, bullets, checklist, quote, code, link, image or parts',
    );
  if (parts.length > LIMITS.parts) bad(where, `at most ${LIMITS.parts} parts on a card`);

  const size = sizeAt(spec, 'textSize', where);
  if (size && size !== 'm')
    for (const p of parts) if (SIZED.has(p.kind as string) && p.textSize === undefined) p.textSize = size;

  const bare = boolAt(spec, 'bare', where) ?? false;
  const border = boolAt(spec, 'border', where);
  if (bare && border) bad(`${where}.border`, 'a bare card has no border; leave border out');
  const shape = shapeAt(spec, 'shape', where);
  if (shape && bare) bad(`${where}.shape`, 'a bare card has no outline to draw a shape with; leave bare out');
  const width = extentAt(spec, 'width', where, MIN_WIDTH, MAX_WIDTH) ?? {
    mode: 'fixed',
    value: shape ? SHAPES[shape][0] : DEFAULT_WIDTH,
  };
  // A shape keeps its proportions: a wider one is taller too.
  const height = shape
    ? {
        mode: 'fixed',
        value: Math.round(
          ((width.mode === 'fixed' ? width.value : SHAPES[shape][0]) * SHAPES[shape][1]) / SHAPES[shape][0],
        ),
      }
    : { mode: 'hug' };
  const x = numberAt(spec, 'x', where, -MAX_COORD, MAX_COORD);
  const y = numberAt(spec, 'y', where, -MAX_COORD, MAX_COORD);
  if ((x === undefined) !== (y === undefined))
    bad(where, 'give both x and y, or neither (then the canvas places the card)');
  const key = keyAt(spec, where);
  return {
    key,
    card: {
      id: rid('c'),
      ...(x !== undefined ? { x, y } : {}),
      width,
      height,
      chrome: {
        background: !bare,
        border: bare ? false : (border ?? true),
        fill: fillAt(spec, 'fill', where) ?? 'white',
        ...(shape ? { shape } : {}),
      },
      components: parts,
      children: [],
    },
  };
}

function keyAt(spec: Obj, where: string) {
  if (!has(spec, 'key')) return undefined;
  if (typeof spec.key !== 'string' || !spec.key.trim()) bad(`${where}.key`, `must be text, not ${shown(spec.key)}`);
  const key = (spec.key as string).trim();
  if (key.length > LIMITS.key) bad(`${where}.key`, `at most ${LIMITS.key} characters`);
  if (/^\d+$/.test(key)) bad(`${where}.key`, 'must not be only digits: a number names a card by its place in the list');
  return key;
}

/** The cards of one call, in order, with their keys. */
export function cardsFrom(raw: unknown, lookups: PartLookups, required: boolean): NewCard[] {
  if (raw === undefined || raw === null) {
    if (required) fail('bad_request', 'cards is required: [{ title, text, bullets, … }]');
    return [];
  }
  if (!Array.isArray(raw)) bad('cards', `must be a list, not ${shown(raw)}`);
  const list = raw as unknown[];
  if (list.length > LIMITS.cards) tooMany('cards', list.length, LIMITS.cards, '. Add the rest with board_add');
  if (required && !list.length) bad('cards', 'needs at least one card');
  const out = list.map((spec, i) => cardFrom(objectAt(spec, `cards[${i}]`), `cards[${i}]`, lookups));
  const seen = new Set<string>();
  out.forEach(({ key }, i) => {
    if (key === undefined) return;
    if (seen.has(key)) bad(`cards[${i}].key`, `"${key}" is used by another card in this call`);
    seen.add(key);
  });
  return out;
}

// ------------------------------------------------------------ naming cards

/**
 * Names a card for an arrow or an edit. In order: a key of a card in this call, a place in this call's
 * cards (a number, or digits, from 0), or the id of a card on the board, nested ones included.
 */
export class CardNames {
  private keys = new Map<string, string>();
  constructor(
    private board: BoardNode,
    private fresh: NewCard[],
  ) {
    for (const { key, card } of fresh) {
      if (key === undefined) continue;
      if (findCard(board, key)) bad('cards', `key "${key}" is already the id of a card on the board; pick another key`);
      this.keys.set(key, card.id as string);
    }
  }
  /** Keys of this call's cards, with the ids they became. */
  keyMap(): Record<string, string> {
    return Object.fromEntries(this.keys);
  }
  resolve(ref: unknown, where: string): string {
    if (typeof ref === 'number') {
      if (!Number.isInteger(ref) || ref < 0 || ref >= this.fresh.length)
        bad(where, `there is no card ${ref} in this call's cards (it has ${this.fresh.length}, counted from 0)`);
      return this.fresh[ref].card.id as string;
    }
    if (typeof ref !== 'string' || !ref)
      bad(where, `must name a card: a key, a place in cards, or a card id, not ${shown(ref)}`);
    const name = (ref as string).trim();
    const keyed = this.keys.get(name);
    if (keyed) return keyed;
    if (/^\d+$/.test(name)) return this.resolve(Number(name), where);
    if (findCard(this.board, name)) return name;
    bad(
      where,
      `no card "${name}" in this call or on the board. Use a key from cards, a place in cards (from 0), or a card id from board_read`,
    );
    return '';
  }
}

// ------------------------------------------------------------ writing ops

export type Written = { op: string; inv: string; label: string };

/** Applies ops to the board as it stands, keeping each with its inverse for the history. */
export class BoardWriter {
  readonly ops: Written[] = [];
  constructor(readonly board: BoardNode) {}

  apply(op: BoardOp, label = LABELS[op.type] ?? 'Change') {
    // The op is written down before it is applied: applying it puts its card or part on the board,
    // and a later edit in the same call must not change what was recorded.
    const text = JSON.stringify(op);
    const inverse = applyBoardOp(this.board, op);
    if (!inverse) fail('bad_request', `That change cannot be made to this board (${op.type})`);
    // A patch lists a field it adds in `unset` (boardOps.ts). Elsewhere a value that was missing, a card's
    // place before it was placed, is stored as null, which the canvas reads as missing: JSON would drop it.
    const inv = JSON.stringify(inverse, (_key, value: unknown) => (value === undefined ? null : value));
    if (text.length + inv.length > MAX_OP) fail('bad_request', 'One change is too large; make the card smaller');
    this.ops.push({ op: text, inv, label });
  }

  /** Refuses before anything is written if the board would no longer fit in a snapshot. */
  checkSize() {
    const unplaced = countCards(this.board, (c) => c.x === undefined);
    // The canvas adds a position to each card it places; leave room for it.
    const size = JSON.stringify(this.board).length + unplaced * 40;
    if (size > MAX_BOARD)
      fail(
        'bad_request',
        `That would make the board ${size} characters, over the ${MAX_BOARD} it can hold. Put the rest on another board, or shorten some cards.`,
      );
  }

  addCard(card: Obj) {
    this.apply({ type: 'createCard', parentId: null, card });
  }

  /** An arrow between two cards on the board. One that already joins them is reused, not doubled. */
  connect(from: string, to: string, where: string): { id: string; from: string; to: string; existed?: true } {
    if (from === to) bad(where, 'an arrow needs two different cards');
    const existing = arrowsOf(this.board).find((a) => a.from === from && a.to === to);
    if (existing) return { ...existing, existed: true };
    const id = rid('a');
    this.apply({ type: 'createArrow', arrow: { id, from: { cardId: from }, to: { cardId: to } } });
    return { id, from, to };
  }
}

function countCards(board: BoardNode, test: (c: Obj) => boolean) {
  let n = 0;
  const walk = (cards: unknown) => {
    if (!Array.isArray(cards)) return;
    for (const c of cards)
      if (isObject(c)) {
        if (test(c)) n++;
        walk(c.children);
      }
  };
  walk(board.cards);
  return n;
}

function arrowsOf(board: BoardNode) {
  const out: { id: string; from: string; to: string }[] = [];
  for (const a of Array.isArray(board.arrows) ? board.arrows : []) {
    if (!isObject(a) || !isObject(a.from) || !isObject(a.to)) continue;
    out.push({ id: plain(a.id), from: plain(a.from.cardId), to: plain(a.to.cardId) });
  }
  return out;
}

/** Arrows from an agent: [{from, to}], each end named as CardNames reads it. */
export function arrowsFrom(raw: unknown, field: string, max: number): { from: unknown; to: unknown; where: string }[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) bad(field, `must be a list of {from, to}, not ${shown(raw)}`);
  const list = raw as unknown[];
  if (list.length > max) tooMany(field, list.length, max);
  return list.map((x, i) => {
    const where = `${field}[${i}]`;
    const arrow = objectAt(x, where);
    onlyFields(arrow, where, ['from', 'to']);
    if (!has(arrow, 'from') || !has(arrow, 'to')) bad(where, 'needs from and to');
    return { from: arrow.from, to: arrow.to, where };
  });
}

// ------------------------------------------------------------ edits

export const EDIT_OPS = [
  'text',
  'items',
  'tick',
  'style',
  'resize',
  'move',
  'delete',
  'add_part',
  'remove_part',
  'move_part',
  'connect',
  'disconnect',
  'board',
  'frame',
  'edit_frame',
  'remove_frame',
] as const;
const EDIT_FIELDS: Record<string, string[]> = {
  text: ['card', 'part', 'text'],
  items: ['card', 'part', 'items'],
  tick: ['card', 'part', 'item', 'done'],
  style: ['card', 'part', 'fill', 'border', 'bare', 'shape', 'textSize'],
  resize: ['card', 'width', 'height'],
  move: ['card', 'x', 'y'],
  delete: ['card'],
  add_part: ['card', 'index', 'inside', ...PART_FIELDS],
  remove_part: ['card', 'part'],
  move_part: ['card', 'part', 'index', 'inside'],
  connect: ['from', 'to'],
  disconnect: ['arrow', 'from', 'to'],
  board: ['wrap', 'overlap'],
  frame: ['name', 'cards'],
  edit_frame: ['frame', 'name', 'cards'],
  remove_frame: ['frame'],
};

type PartHit = { cmp: Obj; list: Obj[]; index: number };

function cardAt(board: BoardNode, e: Obj, where: string, field = 'card'): Obj {
  const ref = e[field];
  if (typeof ref !== 'string' || !ref) bad(`${where}.${field}`, `must be a card id from board_read, not ${shown(ref)}`);
  const hit = findCard(board, ref);
  if (!hit) bad(`${where}.${field}`, `no card "${plain(ref)}" on this board. board_read lists them`);
  return hit!.card;
}

/** A frame on the board, by its id from board_read or by its name when only one has it. */
function frameAt(board: BoardNode, e: Obj, where: string): Obj {
  const ref = e.frame;
  if (typeof ref !== 'string' || !ref) bad(`${where}.frame`, `must be a frame id from board_read, not ${shown(ref)}`);
  const frames = (Array.isArray(board.frames) ? board.frames : []).filter(isObject);
  const byId = frames.find((f) => f.id === ref);
  if (byId) return byId;
  const named = frames.filter((f) => f.name === ref);
  if (named.length > 1) bad(`${where}.frame`, `${named.length} frames are called "${plain(ref)}". Use its id from board_read`);
  if (!named.length) bad(`${where}.frame`, `no frame "${plain(ref)}" on this board. board_read lists them`);
  return named[0];
}

function frameNameAt(e: Obj, where: string): string {
  const name = typeof e.name === 'string' ? e.name.trim() : '';
  if (!name) bad(`${where}.name`, `must be the frame's name, not ${shown(e.name)}`);
  if (name.length > MAX_FRAME_NAME) bad(`${where}.name`, `is ${name.length} characters, and a frame's name has at most ${MAX_FRAME_NAME}`);
  return name;
}

/** A frame's members. As in the canvas, a frame goes round cards on the board itself, not cards inside others. */
function frameCardsAt(board: BoardNode, e: Obj, where: string): { cardId: string }[] {
  if (!Array.isArray(e.cards) || !e.cards.length) bad(`${where}.cards`, `must list at least one card id from board_read`);
  const top = new Set((Array.isArray(board.cards) ? (board.cards as Obj[]) : []).map((c) => c.id));
  const ids = [...new Set(e.cards as unknown[])];
  return ids.map((ref, i) => {
    const card = cardAt(board, { card: ref }, `${where}.cards[${i}]`);
    if (!top.has(card.id as string)) bad(`${where}.cards[${i}]`, `card "${plain(ref)}" is inside another card, and only cards on the board itself can be framed`);
    return { cardId: card.id as string };
  });
}

/** Every part on a card, inside toggles too. */
function partsOf(card: Obj): Obj[] {
  const out: Obj[] = [];
  const walk = (list: unknown) => {
    if (Array.isArray(list))
      for (const p of list)
        if (isObject(p)) {
          out.push(p);
          walk(p.children);
        }
  };
  walk(card.components);
  return out;
}

/** The part an edit names, or the only part of the right kind when it names none. */
function partAt(card: Obj, e: Obj, where: string, kinds: readonly string[], what: string): PartHit {
  if (has(e, 'part')) {
    if (typeof e.part !== 'string') bad(`${where}.part`, `must be a part id from board_read, not ${shown(e.part)}`);
    const hit = findPart(card, e.part);
    if (!hit)
      bad(`${where}.part`, `no part "${plain(e.part)}" on card ${plain(card.id)}. board_read lists each card's parts`);
    if (!kinds.includes(hit!.cmp.kind as string))
      bad(`${where}.part`, `part ${plain(e.part)} is ${shown(hit!.cmp.kind)}; ${what} works on ${kinds.join(', ')}`);
    return hit as PartHit;
  }
  const fits = partsOf(card).filter((p) => kinds.includes(p.kind as string));
  if (fits.length === 1) return findPart(card, fits[0].id) as PartHit;
  if (!fits.length) bad(where, `card ${plain(card.id)} has no ${kinds.join(' or ')} part; add one with add_part`);
  bad(
    `${where}.part`,
    `card ${plain(card.id)} has ${fits.length} parts this could be (${fits.map((p) => plain(p.id)).join(', ')}); name one`,
  );
  return null as never;
}

/** A toggle on the card to put a part in, or null for the card itself. */
function insideAt(card: Obj, e: Obj, where: string): Obj | null {
  if (!has(e, 'inside')) return null;
  if (typeof e.inside !== 'string') bad(`${where}.inside`, `must be a toggle's part id, not ${shown(e.inside)}`);
  const hit = findPart(card, e.inside);
  if (!hit || hit.cmp.kind !== 'toggle')
    bad(`${where}.inside`, `no toggle "${plain(e.inside)}" on card ${plain(card.id)}`);
  return hit!.cmp;
}

/** How many toggles a part sits inside: 0 on the card itself. */
function levelOf(card: Obj, cmpId: unknown): number {
  const walk = (list: unknown, level: number): number => {
    if (!Array.isArray(list) || level > 100) return -1;
    for (const p of list) {
      if (!isObject(p)) continue;
      if (p.id === cmpId) return level;
      const inner = walk(p.children, level + 1);
      if (inner >= 0) return inner;
    }
    return -1;
  };
  return walk(card.components, 0);
}

/** How many levels a part opens below itself: 0 for a plain part, 1 for an empty toggle, more for
 *  toggles inside it. */
function heightOf(part: Obj, depth = 0): number {
  if (part.kind !== 'toggle' && !Array.isArray(part.children)) return 0;
  if (!Array.isArray(part.children) || depth > 100) return 1;
  return 1 + part.children.filter(isObject).reduce((most: number, c: Obj) => Math.max(most, heightOf(c, depth + 1)), 0);
}

/** The level a part put `inside` a toggle would sit at, refused past the nesting limit. */
function levelInside(card: Obj, inside: Obj | null, height: number, where: string): number {
  const level = inside ? levelOf(card, inside.id) + 1 : 0;
  if (level + height > LIMITS.depth)
    bad(
      `${where}.inside`,
      `toggles nest at most ${LIMITS.depth} deep, and this would put a part ${level + height} deep`,
    );
  return level;
}

function indexAt(e: Obj, where: string, length: number): number | null {
  if (!has(e, 'index')) return null;
  if (typeof e.index !== 'number' || !Number.isInteger(e.index))
    bad(`${where}.index`, `must be a whole number, not ${shown(e.index)}`);
  if ((e.index as number) < 0 || (e.index as number) > length)
    bad(`${where}.index`, `must be from 0 to ${length} (it is ${plain(e.index)})`);
  return e.index as number;
}

/** What one edit did, for the reply. */
export type EditResult = {
  op: string;
  card?: string;
  part?: string;
  arrow?: string;
  arrows?: string[];
  frame?: string;
  existed?: true;
  unchanged?: true;
};

/** One edit from board_edit, applied through the writer. `fill` looks up the images and board links a
 *  new part names, before its op is written down. */
export async function applyEdit(
  w: BoardWriter,
  raw: unknown,
  where: string,
  fill: (lookups: PartLookups) => Promise<void>,
): Promise<EditResult> {
  const e = objectAt(raw, where);
  const op = e.op;
  if (typeof op !== 'string' || !(EDIT_OPS as readonly string[]).includes(op))
    bad(`${where}.op`, `must be one of ${EDIT_OPS.join(', ')}, not ${shown(op)}`);
  onlyFields(e, where, ['op', ...EDIT_FIELDS[op as string]]);
  const board = w.board;
  switch (op) {
    case 'text': {
      const card = cardAt(board, e, where);
      const hit = partAt(card, e, where, Object.keys(TEXT_PARTS), 'text');
      const text = textAt(e, 'text', where, TEXT_PARTS[hit.cmp.kind as string]);
      if (text === undefined) bad(`${where}.text`, 'is required');
      w.apply({ type: 'patchComponent', cardId: card.id, cmpId: hit.cmp.id, patch: { text } }, 'Edit text');
      return { op, card: card.id as string, part: hit.cmp.id as string };
    }
    case 'items': {
      const card = cardAt(board, e, where);
      const hit = partAt(card, e, where, ['bullets', 'checklist'], 'items');
      const ticks = hit.cmp.kind === 'checklist';
      const list = itemsAt(e, 'items', where, ticks);
      if (!list || !list.items.length) bad(`${where}.items`, 'needs at least one item');
      if (!ticks) {
        w.apply(
          { type: 'patchComponent', cardId: card.id, cmpId: hit.cmp.id, patch: { items: list!.items } },
          'Edit list',
        );
      } else {
        // An item given as plain text keeps the tick it had, if it was there before.
        const was = new Map<string, boolean>();
        const oldItems = Array.isArray(hit.cmp.items) ? (hit.cmp.items as unknown[]) : [];
        const oldDone = Array.isArray(hit.cmp.done) ? (hit.cmp.done as unknown[]) : [];
        oldItems.forEach((t, i) => {
          if (typeof t === 'string' && !was.has(t)) was.set(t, oldDone[i] === true);
        });
        const done = list!.items.map((t, i) => list!.done[i] ?? was.get(t) ?? false);
        w.apply(
          { type: 'patchComponent', cardId: card.id, cmpId: hit.cmp.id, patch: { items: list!.items, done } },
          'Edit list',
        );
      }
      return { op, card: card.id as string, part: hit.cmp.id as string };
    }
    case 'tick': {
      const card = cardAt(board, e, where);
      const hit = partAt(card, e, where, ['checklist'], 'tick');
      const raw = Array.isArray(hit.cmp.items) ? (hit.cmp.items as unknown[]) : [];
      const items = raw.map(plain);
      let at = -1;
      if (typeof e.item === 'number' && Number.isInteger(e.item)) {
        at = e.item;
        if (at < 0 || at >= items.length)
          bad(`${where}.item`, `there is no item ${at} (the list has ${items.length}, counted from 0)`);
      } else if (typeof e.item === 'string') {
        at = items.indexOf(e.item);
        if (at < 0) {
          const loose = items.flatMap((t, i) =>
            t.trim().toLowerCase() === (e.item as string).trim().toLowerCase() ? [i] : [],
          );
          if (loose.length !== 1)
            bad(
              `${where}.item`,
              `no item ${shown(e.item)} in that checklist. Its items: ${items.map((t, i) => `${i}: ${t}`).join('; ')}`,
            );
          at = loose[0];
        }
      } else bad(`${where}.item`, `must be the item's place (from 0) or its text, not ${shown(e.item)}`);
      const want = boolAt(e, 'done', where) ?? true;
      // The canvas sends the whole list with every tick, its ticks made as long as its items.
      const done = items.map((_, i) => (Array.isArray(hit.cmp.done) ? (hit.cmp.done as unknown[])[i] === true : false));
      if (done[at] === want) return { op, card: card.id as string, part: hit.cmp.id as string, unchanged: true };
      done[at] = want;
      w.apply(
        { type: 'patchComponent', cardId: card.id, cmpId: hit.cmp.id, patch: { items: [...raw], done } },
        want ? 'Tick' : 'Untick',
      );
      return { op, card: card.id as string, part: hit.cmp.id as string };
    }
    case 'style': {
      const card = cardAt(board, e, where);
      const fill = fillAt(e, 'fill', where);
      const border = boolAt(e, 'border', where);
      const bare = boolAt(e, 'bare', where);
      const size = sizeAt(e, 'textSize', where);
      const shape = shapeAt(e, 'shape', where, true);
      if (fill === undefined && border === undefined && bare === undefined && shape === undefined && size === undefined)
        bad(where, 'give at least one of fill, border, bare, shape or textSize');
      if (has(e, 'part') && size === undefined)
        bad(`${where}.part`, 'only textSize changes one part; the rest is the whole card');
      if (bare && (fill !== undefined || border))
        bad(where, 'a bare card has no colour or border; leave fill and border out');
      if (bare && shape && shape !== 'none') bad(where, 'a bare card has no outline to draw a shape with');
      if (shape !== undefined) {
        const was = isObject(card.chrome) && typeof card.chrome.shape === 'string' ? card.chrome.shape : 'none';
        if (shape !== was)
          w.apply(
            shape === 'none'
              ? { type: 'setChrome', cardId: card.id, patch: {}, unset: ['shape'] }
              : { type: 'setChrome', cardId: card.id, patch: { shape } },
            'Card shape',
          );
      }
      const patch: Obj = {};
      if (fill !== undefined) Object.assign(patch, { background: true, fill });
      if (border !== undefined) patch.border = border;
      if (bare === true) Object.assign(patch, { background: false, border: false });
      if (bare === false) Object.assign(patch, { background: true, ...(border === undefined ? { border: true } : {}) });
      if (Object.keys(patch).length)
        w.apply({ type: 'setChrome', cardId: card.id, patch }, fill !== undefined ? 'Card colour' : 'Card style');
      if (size !== undefined) {
        const targets = has(e, 'part')
          ? [partAt(card, e, where, [...SIZED], 'textSize').cmp]
          : partsOf(card).filter((p) => SIZED.has(p.kind as string));
        for (const p of targets)
          if ((p.textSize === 's' || p.textSize === 'l' ? p.textSize : 'm') !== size) {
            w.apply({ type: 'patchComponent', cardId: card.id, cmpId: p.id, patch: { textSize: size } }, 'Text size');
          }
      }
      return { op, card: card.id as string };
    }
    case 'resize': {
      const card = cardAt(board, e, where);
      const width = extentAt(e, 'width', where, MIN_WIDTH, MAX_WIDTH);
      const height = extentAt(e, 'height', where, 60, MAX_HEIGHT);
      if (!width && !height) bad(where, 'give width, height or both: pixels, or "hug" to fit the content');
      w.apply({ type: 'resizeCard', cardId: card.id, ...(width ? { width } : {}), ...(height ? { height } : {}) });
      return { op, card: card.id as string };
    }
    case 'move': {
      const card = cardAt(board, e, where);
      const x = numberAt(e, 'x', where, -MAX_COORD, MAX_COORD);
      const y = numberAt(e, 'y', where, -MAX_COORD, MAX_COORD);
      if (x === undefined || y === undefined) bad(where, 'needs x and y');
      w.apply({ type: 'moveCard', cardId: card.id, x, y });
      return { op, card: card.id as string };
    }
    case 'delete': {
      const card = cardAt(board, e, where);
      w.apply({ type: 'deleteCard', cardId: card.id });
      return { op, card: card.id as string };
    }
    case 'add_part': {
      const card = cardAt(board, e, where);
      const inside = insideAt(card, e, where);
      const target = inside ? (Array.isArray(inside.children) ? inside.children : []) : (card.components as unknown[]);
      const index = indexAt(e, where, target.length);
      const spec: Obj = {};
      for (const k of PART_FIELDS) if (k in e) spec[k] = e[k];
      const lookups = newLookups();
      const part = partFrom(spec, where, lookups, levelInside(card, inside, 0, where));
      await fill(lookups);
      w.apply({
        type: 'addComponent',
        cardId: card.id,
        parentCmpId: inside?.id ?? null,
        ...(index === null ? {} : { index }),
        component: part,
      });
      return { op, card: card.id as string, part: part.id as string };
    }
    case 'remove_part': {
      const card = cardAt(board, e, where);
      if (!has(e, 'part')) bad(`${where}.part`, 'is required');
      const hit = partAt(card, e, where, PART_KINDS.concat(['accordion', 'widget']), 'remove_part');
      w.apply({ type: 'removeComponent', cardId: card.id, cmpId: hit.cmp.id });
      return { op, card: card.id as string, part: hit.cmp.id as string };
    }
    case 'move_part': {
      const card = cardAt(board, e, where);
      if (!has(e, 'part')) bad(`${where}.part`, 'is required');
      const hit = partAt(card, e, where, PART_KINDS.concat(['accordion', 'widget']), 'move_part');
      const inside = insideAt(card, e, where);
      if (inside && (inside === hit.cmp || findPart({ components: [hit.cmp] }, inside.id)))
        bad(`${where}.inside`, 'a part cannot go inside itself');
      levelInside(card, inside, heightOf(hit.cmp), where);
      const target = inside ? (Array.isArray(inside.children) ? inside.children : []) : (card.components as unknown[]);
      const room = target.length - (target === hit.list ? 1 : 0);
      if (!has(e, 'index')) bad(`${where}.index`, 'is required: where the part goes, from 0');
      const index = indexAt(e, where, room)!;
      w.apply({ type: 'placeComponent', cardId: card.id, cmpId: hit.cmp.id, parentCmpId: inside?.id ?? null, index });
      return { op, card: card.id as string, part: hit.cmp.id as string };
    }
    case 'connect': {
      const from = cardAt(board, e, where, 'from').id as string;
      const to = cardAt(board, e, where, 'to').id as string;
      const arrow = w.connect(from, to, where);
      return { op, arrow: arrow.id, ...(arrow.existed ? { existed: true } : {}) };
    }
    case 'disconnect': {
      const arrows = arrowsOf(board);
      let gone: string[];
      if (has(e, 'arrow')) {
        if (has(e, 'from') || has(e, 'to')) bad(where, 'give arrow, or from and to, not both');
        if (!arrows.some((a) => a.id === e.arrow))
          bad(`${where}.arrow`, `no arrow ${shown(e.arrow)} on this board. board_read lists them`);
        gone = [e.arrow as string];
      } else {
        if (!has(e, 'from') || !has(e, 'to')) bad(where, 'give the arrow id, or from and to');
        gone = arrows.filter((a) => a.from === e.from && a.to === e.to).map((a) => a.id);
        if (!gone.length) bad(where, `no arrow from ${shown(e.from)} to ${shown(e.to)}`);
      }
      for (const id of gone) w.apply({ type: 'deleteArrow', arrowId: id });
      return { op, arrows: gone };
    }
    case 'board': {
      // The canvas toolbar's Wrapping and Overlap mode. Overlap off is the board's `push`: cards push each other aside.
      const wrap = boolAt(e, 'wrap', where);
      const overlap = boolAt(e, 'overlap', where);
      if (wrap === undefined && overlap === undefined) bad(where, 'give wrap, overlap or both');
      const patch: Obj = {};
      if (wrap !== undefined) patch.wrap = wrap;
      if (overlap !== undefined) patch.push = !overlap;
      w.apply({ type: 'setBoard', patch }, wrap !== undefined && overlap === undefined ? 'Wrapping' : 'Overlap mode');
      return { op };
    }
    case 'frame': {
      const id = rid('f');
      const frame = { name: frameNameAt(e, where), members: frameCardsAt(board, e, where) };
      w.apply({ type: 'setFrame', frameId: id, frame }, 'Frame cards');
      return { op, frame: id };
    }
    case 'edit_frame': {
      const frame = frameAt(board, e, where);
      if (!has(e, 'name') && !has(e, 'cards')) bad(where, 'give name, cards or both');
      const next = { ...frame };
      if (has(e, 'name')) next.name = frameNameAt(e, where);
      if (has(e, 'cards')) next.members = frameCardsAt(board, e, where);
      w.apply({ type: 'setFrame', frameId: frame.id, frame: next }, has(e, 'cards') ? 'Change frame' : 'Rename frame');
      return { op, frame: frame.id as string };
    }
    case 'remove_frame': {
      const frame = frameAt(board, e, where);
      w.apply({ type: 'setFrame', frameId: frame.id }, 'Remove frame');
      return { op, frame: frame.id as string };
    }
  }
  return null as never;
}

// ------------------------------------------------------------ reading

type ReadPart = Record<string, unknown>;
const str = (x: unknown) => (typeof x === 'string' ? x : undefined);
const strings = (x: unknown) => (Array.isArray(x) ? x.map(plain) : []);

function readPart(p: Obj, depth = 0): ReadPart {
  const out: ReadPart = { id: p.id, kind: p.kind };
  if (str(p.text) !== undefined) out.text = p.text;
  if (p.kind === 'bullets' || p.kind === 'checklist') out.items = strings(p.items);
  if (p.kind === 'checklist')
    out.done = strings(p.items).map((_, i) => (Array.isArray(p.done) ? p.done[i] === true : false));
  if (p.kind === 'link')
    Object.assign(out, {
      url: str(p.url),
      title: str(p.title),
      ...(str(p.description) ? { description: p.description } : {}),
    });
  if (p.kind === 'image') out.image = str(p.media) ?? null;
  if (p.kind === 'board') out.board = { key: str(p.boardId) ?? null, name: str(p.boardName) ?? null };
  if (p.kind === 'accordion') out.body = str(p.body) ?? '';
  if (p.kind === 'widget') out.file = str(p.file) ?? null;
  if (p.kind === 'toggle' || p.kind === 'accordion') out.open = p.open === true;
  if (p.textSize === 's' || p.textSize === 'l') out.textSize = p.textSize;
  if (Array.isArray(p.children) && depth < 100)
    out.parts = p.children.filter(isObject).map((c) => readPart(c, depth + 1));
  return out;
}

/** A card's words as a person reads them, one part to a line. */
function words(parts: ReadPart[], depth = 0): string {
  return parts
    .map((p) => {
      const inner = Array.isArray(p.parts) && depth < 100 ? words(p.parts as ReadPart[], depth + 1) : '';
      let line = '';
      if (p.kind === 'checklist')
        line = (p.items as string[]).map((x, i) => `[${(p.done as boolean[])[i] ? 'x' : ' '}] ${x}`).join('\n');
      else if (p.kind === 'bullets') line = (p.items as string[]).map((x) => '• ' + x).join('\n');
      else if (p.kind === 'link') line = `Link: ${p.title ? `${plain(p.title)} ` : ''}${plain(p.url ?? '')}`.trim();
      else if (p.kind === 'board') line = `Board: ${(p.board as { name: string | null }).name ?? 'a board'}`;
      else if (p.kind === 'accordion') line = [p.text, p.body].filter(Boolean).join('\n');
      else line = typeof p.text === 'string' ? p.text : '';
      return [line, inner].filter(Boolean).join('\n');
    })
    .filter(Boolean)
    .join('\n');
}

const extent = (x: unknown): number | 'hug' =>
  isObject(x) && x.mode === 'fixed' && typeof x.value === 'number' ? x.value : 'hug';

/** The whole board for an agent: every card (nested ones with their parent) with its parts, ids,
 *  colour, size and place, and every arrow with its id. */
export function readBoard(board: BoardNode) {
  const cards: Record<string, unknown>[] = [];
  const walk = (list: unknown, parent: string | null, depth: number) => {
    if (!Array.isArray(list) || depth > 100) return;
    for (const c of list) {
      if (!isObject(c)) continue;
      const parts = Array.isArray(c.components) ? c.components.filter(isObject).map((p) => readPart(p)) : [];
      const chrome = isObject(c.chrome) ? c.chrome : {};
      const fill = typeof chrome.fill === 'string' ? (chrome.fill === 'ink' ? 'paper' : chrome.fill) : 'white';
      cards.push({
        id: c.id,
        text: words(parts),
        ...(parent ? { parent } : {}),
        ...(typeof c.x === 'number' && typeof c.y === 'number' ? { x: Math.round(c.x), y: Math.round(c.y) } : {}),
        width: extent(c.width),
        height: extent(c.height),
        fill,
        border: chrome.border !== false,
        ...(chrome.background === false ? { bare: true } : {}),
        ...(typeof chrome.shape === 'string' && Object.prototype.hasOwnProperty.call(SHAPES, chrome.shape)
          ? { shape: chrome.shape }
          : {}),
        parts,
      });
      walk(c.children, String(c.id), depth + 1);
    }
  };
  walk(board.cards, null, 0);
  const frames = framesOf(board);
  return { cards, arrows: arrowsOf(board), ...(frames.length ? { frames } : {}) };
}

/** The board's frames (KOB-105): each names some cards, and Present shows it as one stop. */
function framesOf(board: BoardNode) {
  const out: { id: string; name: string; cards: string[] }[] = [];
  for (const f of Array.isArray(board.frames) ? board.frames : []) {
    if (!isObject(f) || typeof f.id !== 'string') continue;
    const name = typeof f.name === 'string' && f.name.trim() ? f.name.trim() : 'Frame';
    const members = Array.isArray(f.members) ? f.members : [];
    out.push({
      id: f.id,
      name,
      cards: members.flatMap((m) => (isObject(m) && typeof m.cardId === 'string' ? [m.cardId] : [])),
    });
  }
  return out;
}
