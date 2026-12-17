/**
 * Download Markdown and Copy as Markdown (F13). The page's stored Markdown keeps rich blocks as `atlas-block` JSON
 * so agents can write them back exactly (convex/lib/blocknote.ts). A person needs plain Markdown instead: a table is
 * a table, an image travels inside the file, and a link to another page does not name this computer's port.
 *
 * - A table is a GFM table. Its first row is the header, as Markdown needs one. GFM aligns whole columns, so each
 *   column takes its first cell's alignment. A merged cell is written once, with empty cells where it reached.
 * - An image is a `data:` address inside the file, so the file shows it when it is opened alone, mailed or moved.
 *   A file beside the .md would be lost as soon as the .md travels without it. The image's name rides as the
 *   link's title, which Import gives the uploaded file (src/knowledge/importImages.ts); the block itself comes
 *   back without a name. Past a size budget an image is named instead, so the file stays importable.
 * - A link to a page of this workspace is written from the root (`/w/.../docs/...`), without the address it was
 *   made on: the desktop app's port changes every launch. Import records it as a page link again.
 * - A mention stays `[@Name](mention:id)`, which reads as the name and comes back as the mention.
 * - Bold, italic and strikethrough stay. Markdown reads a mark only when it does not start or end on a space, nor
 *   end on punctuation with a letter right after it (CommonMark's flanking rules), so a space or punctuation at a
 *   mark's edge moves outside it. A mark that cannot be kept that way is dropped and counted.
 * - A numbered list restarted part way is written as a new list, so its new first number is kept.
 * - An empty paragraph between blocks is a no-break space, so the gap stays.
 *
 * What Markdown cannot say is counted in `losses`, so the person can be told once (useReadableExport.ts): colours,
 * underline, alignment other than a column's, toggles (a toggle list is a bullet list, a toggle heading a heading),
 * merged cells, a header column, column widths, a line break inside a heading, a table cell or inline code (a
 * space), files, video and audio (a link or a note), database views and app pages (a link or a note), images not
 * put in (named instead), and marks dropped as above.
 *
 * Read back by Import (convex/lib/blocknote.ts `markdownToBlocks`, and krnl-docs in the core), the blocks come back
 * with a header row on every table. A list restarted at 1 carries on. Both changes are counted.
 * An empty paragraph holds a no-break space.
 *
 * The escaping follows the stored form's (convex/lib/blocknote.ts), which this module cannot import from the client.
 */

import { MAX_DOCUMENT_LENGTH } from '../../shared/markdownLength';

type Inline = {
  type: string;
  text?: string;
  styles?: Record<string, unknown>;
  href?: string;
  content?: Inline[] | string;
  props?: Record<string, unknown>;
};
export type ExportBlock = {
  id?: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: ExportBlock[];
};

export type MarkdownOptions = {
  /** The app's own address, which a page link drops. */
  origin: string;
  /** A stored image may have its name on the attachment alone. */
  fileName?: (url: string) => string | undefined;
  /**
   * An image's bytes as a `data:` address, or undefined when they cannot be read or would take more than `room`
   * characters. Without it no image is put in. Called one image at a time, in page order.
   */
  image?: (url: string, room: number) => Promise<string | undefined>;
  /**
   * Whether an address is one of the page's own files (`atlas://file/...`, or a signed `/api/storage/...` link that
   * carries a download token). Such an address is never written out, only the bytes behind it.
   */
  own?: (url: string) => boolean;
  /** The most image text, in characters, the file may carry: past it an image is named instead. */
  budget?: number;
};

/** What the Markdown could not carry, by kind: a count for things, 1 for a kind of formatting. */
export type LossKind =
  | 'images'
  | 'files'
  | 'views'
  | 'apps'
  | 'blocks'
  | 'colours'
  | 'underline'
  | 'alignment'
  | 'toggles'
  | 'mergedCells'
  | 'headerlessTable'
  | 'listRestart'
  | 'headerColumn'
  | 'columnWidths'
  | 'lineBreaks'
  | 'indents'
  | 'formatting';
export type Losses = Partial<Record<LossKind, number>>;

export type ReadableMarkdown = { markdown: string; losses: Losses };

/** Import takes Markdown files up to 25 MB, so a download stays under it with room for the text. */
export const IMAGE_BUDGET = 20 * 1024 * 1024;
/** Import uploads at most this many images from one file (importImages.ts), so a download carries no more. */
export const MAX_IMAGES = 200;
/**
 * Import makes each image a file of the page, except an SVG, which stays in the text (it could carry script), and
 * the text an import sends is capped at 900,000 characters. SVGs share this much of that, so the file comes back.
 */
export const SVG_BUDGET = 300_000;

const MEDIA = new Set(['image', 'video', 'audio', 'file']);
const LISTS = new Set(['bulletListItem', 'numberedListItem', 'checkListItem', 'toggleListItem']);
/** Blocks Markdown never writes as a paragraph. */
const BLOCKS_OF_THEIR_OWN = new Set([...LISTS, 'heading', 'quote', 'codeBlock', 'table', 'divider']);

const text = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');

/**
 * GFM turns a web address in plain text into a link by rules of its own: where one may start, which characters it
 * takes and which it leaves at the end. Whatever it takes, escapes included, becomes the link's text. So no address is
 * left for GFM to find. One with a scheme is written `<https://...>`, which Markdown reads as exactly what is inside.
 * Anything else that could start one gets a backslash GFM does not link across: `www\.` and, where `<...>` cannot go
 * (a link's own text, a table cell when the address holds a `|`), `https\://`.
 */
const SCHEME_URL = /https?:\/\/[^\s<>\p{Cc}]*/giu;
const defuse = (escaped: string) => escaped.replace(/(https?):/gi, '$1\\:').replace(/(www)\./gi, '$1\\.');

/** Punctuation that ends a sentence stays outside the address, as a reader would take it. */
function trimUrl(url: string) {
  for (let value = url; ; ) {
    const trimmed = value.replace(/[.,:;!?'"*_~]+$/, '');
    const next = trimmed.endsWith(')') && !trimmed.includes('(') ? trimmed.slice(0, -1) : trimmed;
    if (next === value) return value;
    value = next;
  }
}

function escapeText(value: string) {
  return value.replace(/([\\`*_~[\]#!<>|])/g, '\\$1').replace(/&(?=#?\w+;)/g, '\\&');
}

/**
 * A line Markdown would read as the start of a block keeps its first character as text: a list item (`-`, `+`,
 * `1.`, `1)`, also alone on the line), a heading's underline (`=` or `-`, however many), a rule (`- - -`) or a table's
 * divider row (`:-:`). `#`, `>`, `*`, `_`, `~` and backticks are escaped wherever they are.
 */
function lineStart(line: string) {
  const number = /^\d{1,9}(?=[.)](?:\s|$))/.exec(line)?.[0];
  if (number) return `${number}\\${line.slice(number.length)}`;
  if (/^[-+](?:\s|$)/.test(line) || /^[-=:][-=:\s]*$/.test(line)) return `\\${line}`;
  return line;
}

/** Inside a table cell a `|` ends the cell, even in code or an address, unless it is written `\|`. */
const pipes = (value: string, cell: boolean) => (cell ? value.replace(/\|/g, '\\|') : value);

/**
 * Text as Markdown that reads back as the same text. `label` is the text of a link or an image, where an address
 * cannot be a link of its own.
 */
function escape(value: string, cell = false, label = false) {
  if (label) return defuse(escapeText(value));
  let out = '';
  let at = 0;
  for (const match of value.matchAll(SCHEME_URL)) {
    const url = trimUrl(match[0]);
    // In a cell `\|` keeps a pipe in its cell, but inside `<...>` the backslash would stay in the address.
    if (cell && url.includes('|')) continue;
    out += `${defuse(escapeText(value.slice(at, match.index)))}<${url}>`;
    at = match.index + url.length;
  }
  return out + defuse(escapeText(value.slice(at)));
}

function codeSpan(raw: string, cell: boolean) {
  // A code span cannot hold a line break; Markdown reads one as a space anyway.
  const value = raw.replace(/\r?\n/g, ' ');
  const fence = '`'.repeat(Math.max(1, ...Array.from(value.matchAll(/`+/g), (m) => m[0].length + 1)));
  const pad = value.startsWith('`') || value.endsWith('`') || (/^ .+ $/.test(value) && value.trim()) ? ' ' : '';
  return pipes(`${fence}${pad}${value}${pad}${fence}`, cell);
}

/**
 * A link's address in Markdown: angle brackets when it holds a space or a bracket. Markdown reads backslash escapes
 * in an address, so a backslash is doubled: a share's `\\server\folder\` would otherwise lose one and escape `)`.
 */
function destination(href: string, cell = false) {
  const value = href.replace(/[\\<>]|&(?=#?\w+;)/g, '\\$&').replace(/[\r\n]/g, encodeURIComponent);
  return pipes(/[\s()<>]/.test(value) ? `<${value}>` : value, cell);
}

const APP_PATH = /^\/w\/[A-Za-z0-9_-]+(?:\/|$)/;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * A link into this app (a page, a database), from the root: `/w/<workspace>/docs/<page>`. A link made in the desktop
 * app names a loopback port that is gone after the next launch, so any loopback address counts as this app too.
 * Every other link is left as it is.
 */
export function relativePageLink(href: string, origin: string): string {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return href;
  }
  const own = url.origin === new URL(origin).origin || LOOPBACK.has(url.hostname);
  if (!own || !APP_PATH.test(url.pathname)) return href;
  return url.pathname + url.search + url.hash;
}

/** What one export is writing: where links point, the page's own files, and what is being left out. */
type Context = { origin: string; files: Files; losses: Losses };

const lose = (ctx: Context, kind: LossKind, count = 1) => {
  ctx.losses[kind] = (ctx.losses[kind] ?? 0) + count;
};
const coloured = (value: unknown) => typeof value === 'string' && value !== '' && value !== 'default';
const aligned = (value: unknown) => typeof value === 'string' && value !== '' && value !== 'left';

/* ---- Marks ------------------------------------------------------------------------------------------------- */

type Mark = 'strike' | 'bold' | 'italic';
/** Outermost first when two marks start together and end together. */
const MARKS: Mark[] = ['strike', 'bold', 'italic'];
const DELIMITER: Record<Mark, string> = { strike: '~~', bold: '**', italic: '*' };

/** A piece of escaped text a mark can start or end at, with the marks it carries. A link, a mention or a code span
 *  is one piece. */
type Unit = { text: string; marks: Set<Mark> };

/** Escaped text cut where a mark may begin or end: never inside a backslash escape, a character reference or an
 *  address in `<...>` (every other `<` is escaped). */
const PIECES = /\\[\s\S]|<[A-Za-z][A-Za-z0-9+.-]*:[^\s<>]*>|&(?:#\d+|[A-Za-z]+);|[\s\S]/gu;

type Side = 'space' | 'punct' | 'other';
/**
 * How CommonMark sees the character on each side of a run of `*` or `~`. The line's end counts as a space. CommonMark
 * 0.31 (and micromark, which Import uses) counts symbols as punctuation, older parsers do not. Each side takes the
 * stricter reading, so a run that passes here is read in both: inside the mark a symbol counts as punctuation, beside
 * it only punctuation does.
 */
const inside = (ch: string | undefined): Side =>
  ch === undefined || /\s/u.test(ch) ? 'space' : /[\p{P}\p{S}]/u.test(ch) ? 'punct' : 'other';
// micromark (Import) reads text in UTF-16 units, so it sees punctuation past U+FFFF as two halves of nothing: other.
const beside = (ch: string | undefined): Side =>
  ch === undefined || /\s/u.test(ch) ? 'space' : ch.length === 1 && /\p{P}|[!-/:-@[-`{-~]/u.test(ch) ? 'punct' : 'other';
/** A left-flanking run: it can open a mark. */
const canOpen = (before: string | undefined, after: string | undefined) =>
  inside(after) === 'other' || (inside(after) === 'punct' && beside(before) !== 'other');
/** A right-flanking run: it can close one. */
const canClose = (before: string | undefined, after: string | undefined) =>
  inside(before) === 'other' || (inside(before) === 'punct' && beside(after) !== 'other');

const firstChar = (value: string | undefined) => (value ? String.fromCodePoint(value.codePointAt(0)!) : undefined);
const lastChar = (value: string | undefined) => (value ? Array.from(value).pop() : undefined);

type Delimiter = { mark: Mark; open: boolean };

/**
 * The delimiters before each unit (and one list more, after the last): closing ones first, innermost first. A mark
 * that runs longer opens outside one that ends sooner, so marks nest without being closed and opened again.
 */
function plan(units: Unit[]): Delimiter[][] {
  const out: Delimiter[][] = [];
  let open: Mark[] = [];
  for (let i = 0; i <= units.length; i++) {
    const next = units[i]?.marks ?? new Set<Mark>();
    let keep = 0;
    while (keep < open.length && next.has(open[keep])) keep++;
    const here: Delimiter[] = open
      .slice(keep)
      .reverse()
      .map((mark) => ({ mark, open: false }));
    open = open.slice(0, keep);
    const reach = (mark: Mark) => {
      let j = i;
      while (j < units.length && units[j].marks.has(mark)) j++;
      return j;
    };
    for (const mark of MARKS.filter((m) => next.has(m) && !open.includes(m)).sort((a, b) => reach(b) - reach(a))) {
      here.push({ mark, open: true });
      open.push(mark);
    }
    out.push(here);
  }
  return out;
}

/** The first mark Markdown would not read where it is, and the unit to take it off, or undefined when all read. */
function unread(units: Unit[]): { at: number; mark: Mark } | undefined {
  const plans = plan(units);
  for (let i = 0; i < plans.length; i++) {
    const here = plans[i];
    if (!here.length) continue;
    const chars = here.map((d) => DELIMITER[d.mark]).join('');
    let at = 0;
    const spans = here.map((d) => {
      const start = at;
      at += DELIMITER[d.mark].length;
      return [start, at] as const;
    });
    for (let start = 0; start < chars.length; ) {
      let end = start;
      while (end < chars.length && chars[end] === chars[start]) end++;
      const before = start ? chars[start - 1] : lastChar(units[i - 1]?.text);
      const after = end < chars.length ? chars[end] : firstChar(units[i]?.text);
      // GFM reads `~` only in runs of one or two.
      const tooLong = chars[start] === '~' && end - start > 2;
      for (const [j, d] of here.entries()) {
        if (spans[j][0] < start || spans[j][1] > end) continue;
        if (d.open && (tooLong || !canOpen(before, after))) return { at: i, mark: d.mark };
        if (!d.open && (tooLong || !canClose(before, after))) return { at: i - 1, mark: d.mark };
      }
      start = end;
    }
  }
  return undefined;
}

/** Units with their marks written out. A mark Markdown would not read is taken off the unit at its edge, so a space
 *  or punctuation there moves outside it; a letter, a link or code taken off a mark counts as formatting lost. */
function marked(units: Unit[], ctx: Context): string {
  for (let guard = units.length * MARKS.length + 1; guard > 0; guard--) {
    const off = unread(units);
    if (!off) break;
    units[off.at].marks.delete(off.mark);
    if (!/^(?:\s|[\p{P}\p{S}])+$/u.test(units[off.at].text)) lose(ctx, 'formatting');
  }
  const plans = plan(units);
  let out = '';
  for (let i = 0; i <= units.length; i++) {
    out += plans[i].map((d) => DELIMITER[d.mark]).join('');
    if (i < units.length) out += units[i].text;
  }
  return out;
}

/* ---- Inline text ------------------------------------------------------------------------------------------- */

/** Inline content as Markdown, before line breaks are written out. */
/**
 * Code in a table cell that holds an odd run of backslashes before a `|`: the table reads `\\` as one escaped
 * backslash and the `|` after it as the cell's end, and no way of writing it reads back the same.
 */
const PIPE_AFTER_BACKSLASH = /(?<!\\)(?:\\\\)*\\\|/;

function inlineText(content: unknown, ctx: Context, cell: boolean, label = false): string {
  if (typeof content === 'string') return escape(content, cell, label).split('\n').map(lineStart).join('\n');
  if (!Array.isArray(content)) return '';
  const units: Unit[] = [];
  const whole = (value: string, marks = new Set<Mark>()) => units.push({ text: value, marks });
  for (const item of content as (Inline | string)[]) {
    const node = typeof item === 'string' ? { type: 'text', text: item } : item;
    if (node.type === 'link') {
      const words = inlineText(node.content ?? [], ctx, cell, true) || escape(text(node.href), cell, true);
      whole(`[${words}](${destination(relativePageLink(text(node.href), ctx.origin), cell)})`);
      continue;
    }
    if (node.type === 'mention') {
      const name = text(node.props?.name);
      const id = text(node.props?.memberId);
      whole(/^[a-z0-9]{10,64}$/.test(id) ? `[@${escape(name, cell, true)}](mention:${id})` : `@${escape(name, cell, label)}`);
      continue;
    }
    if (node.type !== 'text') {
      whole(escape(text(node.text), cell, label));
      continue;
    }
    const styles = node.styles ?? {};
    if (styles.underline) lose(ctx, 'underline');
    if (coloured(styles.textColor) || coloured(styles.backgroundColor)) lose(ctx, 'colours');
    const marks = new Set(MARKS.filter((mark) => styles[mark]));
    const raw = text(node.text);
    if (styles.code && cell && PIPE_AFTER_BACKSLASH.test(raw)) lose(ctx, 'formatting');
    else if (styles.code) {
      if (/\n/.test(raw)) lose(ctx, 'lineBreaks');
      whole(codeSpan(raw, cell), marks);
      continue;
    }
    for (const piece of escape(raw, cell, label).match(PIECES) ?? []) units.push({ text: piece, marks: new Set(marks) });
  }
  return marked(units, ctx).split('\n').map(lineStart).join('\n');
}

function inline(content: unknown, ctx: Context, cell = false): string {
  return breaks(inlineText(content, ctx, cell));
}

/**
 * A line break inside a paragraph is a backslash at the end of the line. Two spaces would do too, but then an empty
 * line (two breaks in a row) is a line of spaces, which Markdown reads as the end of the paragraph. Markdown drops
 * spaces at the start of a line, so those are written as character references. Breaks at the very end show nothing
 * and would leave a stray backslash, so they go.
 */
function breaks(value: string) {
  return value
    .replace(/\n+$/, '')
    .replace(/(^|\n)([ \t]+)/g, (_, start: string, space: string) =>
      start + space.replace(/ /g, '&#32;').replace(/\t/g, '&#9;'),
    )
    .replace(/\n/g, '\\\n');
}

/** One line of inline text, for a heading or a table cell, where a line break would end the block: a break is a
 *  space. */
function oneLine(content: unknown, ctx: Context, cell = false) {
  const value = inlineText(content, ctx, cell).replace(/\n+$/, '');
  if (value.includes('\n')) lose(ctx, 'lineBreaks');
  return breaks(value.replace(/\n/g, ' '));
}

/* ---- Blocks ------------------------------------------------------------------------------------------------ */

type TableCell = { type?: string; content?: unknown; props?: Record<string, unknown> };
const ALIGN: Record<string, string> = { left: '---', center: ':---:', right: '---:', justify: '---' };
/** How many rows or columns a merged cell covers. */
const span = (value: unknown) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 1 ? Math.min(n, 1000) : 1;
};

function table(block: ExportBlock, ctx: Context): string[] {
  const content = block.content as
    | { rows?: { cells: unknown[] }[]; headerRows?: number; headerCols?: number; columnWidths?: unknown[] }
    | undefined;
  const rows = (content?.rows ?? []).map((row) =>
    row.cells.map((raw): TableCell => (typeof raw === 'string' || Array.isArray(raw) ? { content: raw } : (raw as TableCell))),
  );
  if (rows.length && !content?.headerRows) lose(ctx, 'headerlessTable');
  if (content?.headerCols) lose(ctx, 'headerColumn');
  if (content?.columnWidths?.some((width) => width !== null && width !== undefined)) lose(ctx, 'columnWidths');
  // Where each cell sits. A merged cell takes the first place it covers; the others are null, written empty, so the
  // cells after it stay in their own columns.
  const grid: (TableCell | null)[][] = rows.map(() => []);
  rows.forEach((row, r) => {
    let c = 0;
    for (const cell of row) {
      while (grid[r][c] !== undefined) c++;
      const across = span(cell.props?.colspan);
      const down = span(cell.props?.rowspan);
      if (across > 1 || down > 1) lose(ctx, 'mergedCells');
      for (let dr = 0; dr < down && r + dr < rows.length; dr++)
        for (let dc = 0; dc < across; dc++) grid[r + dr][c + dc] = dr || dc ? null : cell;
      c += across;
    }
  });
  const width = Math.max(0, ...grid.map((row) => row.length));
  if (!width) return [];
  // GFM aligns a whole column: the first row's cell sets it, and a cell below aligned otherwise loses its own.
  const columns = Array.from({ length: width }, (_, i) => text(grid[0]?.[i]?.props?.textAlignment) || 'left');
  let mixed = false;
  let colour = false;
  // A line break inside a cell would end the row. It becomes a space: `<br>` would show as a break elsewhere but
  // come back from Import as the text "<br>".
  const cell = (c: TableCell | null | undefined, i: number) => {
    if (!c) return ' ';
    if ((text(c.props?.textAlignment) || 'left') !== columns[i]) mixed = true;
    if (coloured(c.props?.backgroundColor) || coloured(c.props?.textColor)) colour = true;
    // A table drops the spaces at a cell's ends; those at its start are references already (breaks()).
    const value = oneLine(c.content ?? [], ctx, true).replace(/[ \t]+$/, (end) => end.replace(/ /g, '&#32;').replace(/\t/g, '&#9;'));
    return value || ' ';
  };
  const line = (cells: (TableCell | null)[]) => `| ${Array.from({ length: width }, (_, i) => cell(cells[i], i)).join(' | ')} |`;
  const lines = [line(grid[0] ?? []), `| ${columns.map((a) => ALIGN[a] ?? '---').join(' | ')} |`, ...grid.slice(1).map(line)];
  if (mixed || columns.includes('justify')) lose(ctx, 'alignment');
  if (colour) lose(ctx, 'colours');
  return lines;
}

type Rendered = { lines: string[]; list?: string };

/** The page's own files: which addresses are its own, and the bytes read for each image (undefined: not put in). */
type Files = { fileName?: MarkdownOptions['fileName']; own: (url: string) => boolean; inside: (string | undefined)[] };

const WEB = /^https?:\/\//i;
/** A signed file link of any KRNL OS server, this one or another (an earlier desktop launch, another home): it
 *  carries a download token, so it is never written out even when this page cannot read it. */
const STORAGE_LINK = /^https?:\/\/[^/?#]+\/api\/storage\/[^?#]*\?(?:[^#]*&)?(?:storageId|token)=/i;
/** The page's own file, whatever its address looks like. */
const ownFile = (url: string, own?: (url: string) => boolean) =>
  url.startsWith('atlas://') ||
  (WEB.test(url) && (STORAGE_LINK.test(url) || !!own?.(url))) ||
  (!WEB.test(url) && !url.startsWith('data:'));

const emptyParagraph = (block: ExportBlock) =>
  block.type === 'paragraph' &&
  !(block.children ?? []).length &&
  (Array.isArray(block.content) ? block.content.length === 0 : !text(block.content));

function render(blocks: ExportBlock[], ctx: Context, page = false): string[] {
  const out: string[] = [];
  let previousList: string | undefined;
  let ordinal = 0;
  let delimiter = '.';
  // The empty paragraphs at the end of the page are the editor's room to type, not a gap the writer left. Under a
  // block an empty paragraph was put there, so it stays.
  let last = blocks.length - 1;
  while (page && last >= 0 && emptyParagraph(blocks[last])) last--;
  for (const [i, block] of blocks.entries()) {
    if (i > last) break;
    if (block.type === 'numberedListItem') {
      const start = Number(block.props?.start);
      const given = block.props?.start !== undefined && Number.isInteger(start) && start >= 0;
      if (!previousList?.startsWith('numberedListItem')) {
        ordinal = given ? start : 1;
        delimiter = '.';
      } else if (given) {
        // A list restarted part way: Markdown starts a new list where the delimiter changes.
        if (start === 1) lose(ctx, 'listRestart');
        ordinal = start;
        delimiter = delimiter === '.' ? ')' : '.';
      } else ordinal++;
    }
    const { lines, list } = emptyParagraph(block)
      ? { lines: ['&nbsp;'], list: undefined }
      : one(block, ctx, `${ordinal}${delimiter}`);
    if (!lines.length) {
      previousList = undefined;
      continue;
    }
    // Items of one list stay together; every other block is a paragraph of its own.
    if (out.length && !(list && list === previousList)) out.push('');
    out.push(...lines);
    previousList = list;
  }
  return out;
}

/** What a block's own props say that Markdown cannot: colours and alignment. */
function blockLosses(block: ExportBlock, ctx: Context) {
  const props = block.props ?? {};
  if (coloured(props.textColor) || coloured(props.backgroundColor)) lose(ctx, 'colours');
  if (block.type !== 'table' && aligned(props.textAlignment)) lose(ctx, 'alignment');
  if (block.type === 'toggleListItem' || props.isToggleable === true) lose(ctx, 'toggles');
}

function one(block: ExportBlock, ctx: Context, number: string): Rendered {
  const props = block.props ?? {};
  const kids = block.children ?? [];
  blockLosses(block, ctx);
  const nested = (indent: string) => render(kids, ctx).map((line) => (line ? indent + line : line));
  switch (block.type) {
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(props.level) || 1));
      return { lines: [`${'#'.repeat(level)} ${oneLine(block.content, ctx)}`, ...flat(kids, ctx)] };
    }
    case 'bulletListItem':
    case 'toggleListItem':
    case 'checkListItem':
    case 'numberedListItem': {
      const marker =
        block.type === 'numberedListItem' ? number : block.type === 'checkListItem' ? `- [${props.checked ? 'x' : ' '}]` : '-';
      const indent = ' '.repeat(block.type === 'numberedListItem' ? marker.length + 1 : 2);
      const [written = '', ...rest] = inline(block.content, ctx).split('\n');
      // An empty item is written with a no-break space. Empty, a to-do is a bullet whose text is "[ ]", an item ends
      // before a blank line (so the blocks under it fall out), and a nested one cannot start under its parent's text.
      const first = written || '&nbsp;';
      const body = [`${marker} ${first}`, ...rest.map((line) => indent + line)];
      const below = nested(indent);
      // A list inside an item follows it at once; anything else needs a blank line to stay in the item.
      // A numbered list may follow text at once only when it starts at 1.
      const tight = kids.every((k) => LISTS.has(k.type)) && !/^(?!1[.)])\d+[.)]/.test(below[0]?.trimStart() ?? '');
      // The delimiter is part of the list's kind: a change of delimiter is a new list.
      const list = block.type === 'numberedListItem' ? `${block.type}${number.slice(-1)}` : block.type;
      return { lines: below.length ? [...body, ...(tight ? [] : ['']), ...below] : body, list };
    }
    case 'quote': {
      // Import reads the paragraphs a quote starts with as its own text, so a block under the quote that Markdown
      // writes as a paragraph (text, an image, a link) would join it. Such children follow the quote instead.
      const joins = kids.length > 0 && !BLOCKS_OF_THEIR_OWN.has(kids[0].type);
      const inner = [...inline(block.content, ctx).split('\n'), ...(kids.length && !joins ? ['', ...render(kids, ctx)] : [])];
      return { lines: [...inner.map((line) => (line ? `> ${line}` : '>')), ...(joins ? flat(kids, ctx) : [])] };
    }
    case 'codeBlock': {
      const code = Array.isArray(block.content)
        ? (block.content as (Inline | string)[]).map((c) => typeof c === 'string' ? c : text(c.text)).join('')
        : text(block.content);
      // Import reads these two languages as blocks of the app's own, so the code would come back as something else.
      const stored = /[\s`]|^atlas-(block|database-view)$/.test(text(props.language));
      if (stored) lose(ctx, 'formatting');
      const language = stored ? '' : text(props.language);
      const fence = '`'.repeat(Math.max(3, ...Array.from(code.matchAll(/`+/g), (m) => m[0].length + 1)));
      return { lines: [`${fence}${language === 'text' ? '' : language}`, ...code.split('\n'), fence, ...flat(kids, ctx)] };
    }
    case 'divider':
      return { lines: ['---', ...flat(kids, ctx)] };
    case 'table':
      return { lines: [...table(block, ctx), ...flat(kids, ctx)] };
    case 'paragraph': {
      // A paragraph of nothing but line breaks still holds its place.
      const body = inline(block.content, ctx) || '&nbsp;';
      return { lines: [...body.split('\n'), ...flat(kids, ctx)] };
    }
    default:
      if (MEDIA.has(block.type)) return { lines: [...media(block, ctx), ...flat(kids, ctx)] };
      return { lines: other(block, ctx) };
  }
}

/** Children of a block Markdown cannot nest under (a paragraph, a heading): they follow it, a blank line apart, and
 *  the indent is counted as lost. */
function flat(kids: ExportBlock[], ctx: Context) {
  const lines = render(kids, ctx);
  if (lines.length) lose(ctx, 'indents');
  return lines.length ? ['', ...lines] : [];
}

const quoteTitle = (value: string) => `"${value.replace(/["\\]/g, '\\$&').replace(/[\r\n]+/g, ' ')}"`;

function media(block: ExportBlock, ctx: Context): string[] {
  const props = block.props ?? {};
  const url = text(props.url);
  const name = (text(props.name) || ctx.files.fileName?.(url) || '').replace(/[\r\n]+/g, ' ');
  const caption = text(props.caption).replace(/[\r\n]+/g, ' ');
  const own = !!url && ctx.files.own(url);
  const description = [name, caption !== name && caption].filter(Boolean).join(' · ');
  if (block.type === 'image') {
    // The page's own image travels as its bytes, never as its address: a signed address carries a download token.
    const address = own || url.startsWith('data:') ? ctx.files.inside.shift() : url;
    if (address) return [`![${escape(caption, false, true)}](${destination(address)}${name ? ` ${quoteTitle(name)}` : ''})`];
    lose(ctx, 'images');
    return [`*${escape(`Image not included: ${description || 'an image'}`)}*`];
  }
  // A file, video or sound is never put in the Markdown: a link to it on the web, or its name.
  lose(ctx, 'files');
  const label = escape(description || url, false, true);
  if (!own && WEB.test(url)) return [`[${label}](${destination(relativePageLink(url, ctx.origin))})`];
  return [`*${escape(`File not included: ${description || 'a file'}`)}*`];
}

/** A block of the app's own (a database view, an app page): a link to it when it has an address, else its text. */
function other(block: ExportBlock, ctx: Context): string[] {
  const props = block.props ?? {};
  lose(ctx, block.type === 'databaseView' ? 'views' : block.type === 'appPage' ? 'apps' : 'blocks');
  const label =
    [text(props.databaseName), text(props.viewName)].filter(Boolean).join(' · ') || text(props.title) || text(props.name);
  const url = text(props.url);
  const lines: string[] = [];
  let href = '';
  try {
    href = url ? relativePageLink(new URL(url, ctx.origin).href, ctx.origin) : '';
  } catch {
    // An address that does not parse is left out; the label still says what was there.
  }
  if (href && label) lines.push(`[${escape(label, false, true)}](${destination(href)})`);
  else if (label) lines.push(escape(label));
  const body = Array.isArray(block.content) ? inline(block.content, ctx) : '';
  if (body) lines.push(...(lines.length ? [''] : []), ...body.split('\n'));
  // A block with no text and no address (a live app page) is named, so the reader knows something was there.
  if (!lines.length) lines.push(`*${escape(`Not included: ${block.type === 'appPage' ? 'an app page' : 'a block'}`)}*`);
  return [...lines, ...flat(block.children ?? [], ctx)];
}

function* imageUrls(blocks: ExportBlock[], own: (url: string) => boolean): Generator<string> {
  for (const block of blocks) {
    const url = text(block.props?.url);
    if (block.type === 'image' && url && (own(url) || url.startsWith('data:'))) yield url;
    yield* imageUrls(block.children ?? [], own);
  }
}

/** One blank line at most between blocks, but a code block keeps every line it has. */
function tidy(lines: string[]) {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const bare = line.replace(/^[\s>]*/, '');
    const mark = /^(`{3,}|~{3,})/.exec(bare)?.[1];
    const after = mark ? bare.slice(mark.length) : '';
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length && !after.trim()) fence = undefined;
    }
    // A line that starts with a code span is no fence: a backtick fence's language cannot hold a backtick.
    else if (mark && !(mark[0] === '`' && after.includes('`'))) fence = mark;
    else if (line === '' && (!out.length || out[out.length - 1] === '')) continue;
    out.push(line);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

/**
 * The page as Markdown a person can open anywhere, and what it could not carry. Images are read one at a time in
 * page order, each told how much room is left, so one too large for the file is never read at all.
 */
export async function readableMarkdown(blocks: ExportBlock[], options: MarkdownOptions): Promise<ReadableMarkdown> {
  const own = (url: string) => ownFile(url, options.own);
  // Read each file once. Every occurrence still uses space and a place in the import queue.
  const cache = new Map<string, string | undefined>();
  const files: Files = { own, inside: [], fileName: options.fileName };
  let room = options.budget ?? IMAGE_BUDGET;
  let svgRoom = SVG_BUDGET;
  let count = 0;
  for (const url of imageUrls(blocks, own)) {
    if (!cache.has(url) && room > 0 && count < MAX_IMAGES) {
      cache.set(url, url.startsWith('data:') ? url : await options.image?.(url, room).catch(() => undefined));
    }
    const data = cache.get(url);
    const svg = data?.startsWith('data:image/svg') ?? false;
    const fits = count < MAX_IMAGES && data !== undefined && data.length <= room && (!svg || data.length <= svgRoom);
    if (fits) {
      room -= data.length;
      if (svg) svgRoom -= data.length;
      else count++;
    }
    files.inside.push(fits ? data : undefined);
  }
  const ctx: Context = { origin: options.origin, files, losses: {} };
  const lines = tidy(render(blocks, ctx, true));
  // A page that opens with a rule, a "Key: value" line and a rule would read back as front matter.
  if (lines[0] === '---') lines[0] = '***';
  const markdown = lines.join('\n');
  // Do not turn a page at the import limit into a file one character over it.
  const newline = markdown.length > 0 && markdown.length < MAX_DOCUMENT_LENGTH;
  return { markdown: newline ? `${markdown}\n` : markdown, losses: ctx.losses };
}
